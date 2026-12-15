---
title: "The distributed lock trap: why an event was processed twice even with a lock"
date: 2026-03-01 11:44:21
updated: 2026-08-12 21:07:10
publish: true
tags:
  - ZZOL
  - distributed-lock
  - redis
series: ZZOL Dev Log
---
ZZOL uses Redis Stream as its event bus. Almost every domain event, from room creation and game start to roulette results, goes through Redis Stream. At some point I realized that an event **can arrive more than once**, and this post records how I designed idempotency handling to deal with that.

## The problem: why does an event arrive twice?

At first I didn't think about duplicate events at all. I assumed that once an event was published to Redis Stream, a listener would read it and process it, and that would be the end of it. Then I noticed something odd in the production logs.

```
[INFO] 룰렛 결과 DB 저장 완료: eventId=abc-123, joinCode=A1B2
[INFO] 룰렛 결과 DB 저장 완료: eventId=abc-123, joinCode=A1B2
```

The same event had been processed twice under the same `eventId`, and the person picked to pay ended up in the DB as two rows.

When I traced the cause, it came down to how `StreamMessageListenerContainer` works. ZZOL reads messages with `StreamOffset.fromStart()` and no Consumer Group. With this setup, the Container reads the Stream from the beginning every time it starts. Docker HEALTHCHECK restarting the container, Recovery restarting the Container, a deploy: whatever the reason, once the Container restarts it reads events it has already processed.

Redis Stream itself only gives at-least-once delivery: "Every message is delivered at least once, but exactly once is not guaranteed."

Why is this a problem? If the roulette result event (`RouletteSpinEvent`) is processed twice, the same person picked to pay gets INSERTed into the DB twice. If saving a mini-game result (`MiniGameFinishedEvent`) runs twice, the same player's score goes in as two rows. Dashboard statistics drift, and in the worst case the game flow itself gets tangled.

### Doesn't fromStart() reread everything on every restart?

That question comes up naturally. If 10,000 events have piled up in the Stream, does every restart reread all 10,000?

To keep that from happening, `StreamPublisher` applies MAXLEN trimming when it publishes.

```java
stringRedisTemplate.opsForStream().add(
    StreamRecords.newRecord().in(key.getRedisKey()).ofObject(...),
    XAddOptions.maxlen(maxLength).approximateTrimming(true)  // maxLength=100
);
```

With `MAXLEN ~ 100`, no more than about 100 entries build up in the Stream. Since it's approximate trimming (`~`), it isn't exactly 100, but old messages get cut off somewhere around 100. On restart the listener reads at most 100 entries, and anything already processed is skipped by a done key check.

I picked 100 because the shared setting for every stream (`room`, `room:join`, `cardgame:select`, `minigame`, `racinggame`) is `max-length: 100`. One game usually produces 20 to 30 events, and at peak time 3 to 4 rooms are running at once, so 100 entries is enough to hold the recent events.

This setup does have a limit. If we scale out to multiple instances, fromStart() makes every instance read every event, so at that point we'd have to switch to a Consumer Group. For now we run a single instance with MAXLEN 100, so I judged the actual cost of fromStart() to be negligible.

## Weighing the options: at first I tried to stop it in the DB

### First attempt: a DB unique constraint

The first thing that came to mind was blocking it in the DB. Create a table that records processed events, put a UNIQUE constraint on `event_id`, and catch and ignore the exception on a duplicate INSERT.

Looking at the actual code in `MiniGameResultSaveEventListener` makes it clear right away why this doesn't work.

```java
public void handle(MiniGameFinishedEvent event) {
    final RoomEntity roomEntity = roomJpaRepository
        .findFirstByJoinCodeOrderByCreatedAtDesc(event.joinCode())
        .orElseThrow(...);
    final MiniGameEntity miniGameEntity = miniGameJpaRepository
        .findByRoomSessionAndMiniGameType(roomEntity, miniGameType)
        .orElseThrow(...);
    // ... look up room, look up mini-game, compute results ...
    for (Player player : room.getPlayers()) {
        miniGameResultJpaRepository.save(resultEntity);  // one INSERT per player
    }
}
```

The event handler isn't a single INSERT. It's a longer flow: look up the room, look up the mini-game, build a result per player, then do several INSERTs. If the UNIQUE constraint only fires at the last INSERT, all the lookups and computation before it are wasted. And when the handler does an UPDATE instead of an INSERT, like `RoulettePersistenceService.saveRoomStatus()`, a UNIQUE constraint doesn't apply at all.

### Second attempt: Consumer Group

This is the textbook approach for Redis Stream. You create a Consumer Group, send `XACK` after processing an event, and you won't receive that event again. It's the closest structure to exactly-once.

But a Consumer Group brings things you have to manage: monitoring the PEL (Pending Entries List), reclaiming stuck messages with XCLAIM, and re-registering a Consumer after it dies unexpectedly. ZZOL runs a single instance. Consumer Groups are built for the case where "several Consumers split the reading of one Stream", and on a single instance I judged that this management overhead was too much for what we'd get out of it.

Also, using a Consumer Group doesn't remove the need for idempotency. If the app dies before `XACK`, the same message is delivered again. A Consumer Group makes duplicate delivery less frequent, but it can't eliminate it. So a structure that is "safe even if an event arrives twice" is needed either way.

### Final choice: distributed lock + completion marker

I chose a structure that handles two problems separately.

- **Distributed lock**: prevents the same event from running twice at the same time.
- **Completion marker (done key)**: skips events that were already processed earlier.

There were three reasons for this choice.

First, it can be applied without changing the event handler logic. Since AOP does the duplicate check before the method is entered, the business logic can be written on the assumption that "each event comes in exactly once."

Second, it works the same way for UPDATEs and compound logic, not just INSERTs. The done key check happens at the method level, so it doesn't matter what the method does inside.

Third, Redisson was already in the project for distributed locking. I could build this without adding a new dependency.

## Design: why each annotation value is what it is

### The annotation

```java
@Target(ElementType.METHOD)
@Retention(RetentionPolicy.RUNTIME)
public @interface RedisLock {
    String key();                          // SpEL expression
    String lockPrefix() default "lock:";
    String donePrefix() default "done:";
    long waitTime() default 0;            // lock wait time (ms)
    long leaseTime() default 5000;        // lock hold time (ms)
    long doneTtl() default 600000;        // done key TTL (ms)
}
```

### key: why SpEL

At first I was going to put a fixed string in `String key()`. But the unique identifier lives in a different place for each event.

```java
// each event exposes its identifier differently
RouletteSpinEvent           → event.eventId()
MiniGameFinishedEvent       → event.eventId()
StartMiniGameCommandEvent   → event.eventId()
```

Right now they're all `eventId()`, but later we might need a composite key like `joinCode + miniGameType`. With SpEL (Spring Expression Language), the key can be built dynamically at runtime by pulling fields out of the method parameters. It's the same idea as using expressions like `#result` or `#id` in `@Cacheable` or `@PreAuthorize`.
```java
@RedisLock(key = "#event.eventId()")
public void handle(RouletteSpinEvent event) { ... }
```

The SpEL parser turns `#event.eventId()` into an actual value like `"abc-123"`, which is combined with `lockPrefix` to give the final lock key `event:lock:abc-123`.

### waitTime=0: is giving up immediately the right call?

In Redisson's `tryLock(waitTime, leaseTime, unit)`, `waitTime` means "how long to wait at most if the lock is already held." The behavior looks like this.

```
tryLock(waitTime=0):
  ask Redis "is the lock free?"
    → if free → acquire lock → return true
    → if held → don't wait, immediately → return false

tryLock(waitTime=100ms):
  ask Redis "is the lock free?"
    → if free → acquire lock → return true
    → if held → wait and retry for 100ms
      → released within 100ms → acquire lock → return true
      → still held after 100ms → return false
```

At first I set `waitTime=100`. I was worried that "if tryLock fails because of network latency, won't the event be lost?"

But after checking how Redisson's `tryLock` behaves, that worry turned out to be unnecessary. `waitTime` is **the time to wait when the lock is held, after the request has reached Redis**. It isn't a timeout for the network call itself. When the Redis network fails or the connection fails, tryLock doesn't return false: it **throws an exception** such as `RedisConnectionException` or `RedisTimeoutException`. So false from tryLock means "Redis was reached normally, but the lock was already held."

So a false means "another thread is processing the same event," and the right thing is to give up right away without waiting. Once that processing finishes, the done key gets marked, and if the same event shows up again later, the done key filters it out.

Separately from `waitTime`, though, tryLock can block for up to Redisson's `timeout` setting while it sends a command to Redis and waits for the reply. When Redis is healthy this takes 1 to 5ms, but when Redis slows down (slowlog entries, low memory, and so on), the thread can be held for the full `timeout`. Redisson's default `timeout` is 3 seconds, so I tuned it down to 1 second to fail fast.

What happens if waitTime is not 0? The thread sits in the lock wait queue. The Redis Stream listener thread pool gets tied up, and other events back up behind it. This is especially bad for a stream like `room:join` that runs on a single thread (core=1, max=1): if one event spends 100ms waiting on a lock, every join event after it is delayed.

### leaseTime=5000ms: why 5 seconds

This is the time after which the lock is released automatically. It covers the case where the event handler dies abnormally (OOM, thread interrupt, and so on) and the `unlock()` in `finally` never runs.

There were three options.

```
leaseTime=1000ms  → handler must finish within 1s. If a DB query is slow, the lock is released first → risk of duplicate processing
leaseTime=5000ms  → 50x the actual run time (~100ms). Plenty of safety margin + recovers 5s after an abnormal exit
leaseTime=30000ms → after an abnormal exit, the event can't be processed for 30s. Too long a wait
```

I chose 5 seconds. Actual handler run time is under 100ms in most cases, so the safety margin is large, and even after an abnormal exit the next attempt can happen in 5 seconds.

### doneTtl=600000ms (10 minutes): why 10 minutes

This is how long the done key stays in Redis. Once it expires, the done key is gone and the same event could be processed again.

I based it on the ZZOL game lifecycle. From creating a room to finishing the game takes 10 to 15 minutes at most. Realistically, the same event isn't going to arrive again after the game is over. With 10 minutes, duplicates are fully blocked while a game is in progress, and the Redis memory is reclaimed on its own after the game ends.

An hour or 24 hours would be safer, but it would take up Redis memory. ZZOL runs Redis on an EC2 t4g.medium, and memory there is not plentiful. A single done key is only a few dozen bytes, but with dozens of events per game, they add up.

A done key is a plain String with the structure `{donePrefix}{eventId}`. Each one gets its own TTL through `opsForValue().set(key, "done", Duration)`. I also considered a Hash (HSET), but Redis doesn't support per-field TTLs on a Hash by default (before Redis 7.4), so individual expiry per event wasn't possible. A String SET fit this use better.

## AOP implementation: why the double check is needed

### First implementation (buggy)

This is how I implemented it at first.

```java
// step 1: check the done key
if (isAlreadyProcessed(doneKey)) return null;

// step 2: acquire the lock
if (!lock.tryLock(...)) return null;

// step 3: business logic
Object result = joinPoint.proceed();

// step 4: mark as done
markAsDone(doneKey, doneTtl);
```

I thought the order "check done key → acquire lock → run → mark done" would be enough. But this code has a race condition.

```
Thread A: isAlreadyProcessed → false (passes)
Thread B: isAlreadyProcessed → false (passes)  ← A hasn't marked done yet
Thread A: tryLock → success → run business logic → mark done → unlock
Thread B: tryLock → success (A already released it!) → run business logic → duplicate!
```

With `waitTime=0` you might expect B to bounce off right away, but the problem is **timing**. If B calls tryLock right after A releases the lock, the lock is free, so B acquires it normally. B already passed the first done key check, so it runs the business logic without knowing about the done key A just marked.

### How the double check blocks the race condition

Single check (bug)
```mermaid
sequenceDiagram
    participant A as Thread A
    participant R as Redis
    participant B as Thread B

    Note over A,B: Single Check - Race Condition

    A->>R: GET done:abc
    R-->>A: nil

    A->>R: LOCK lock:abc
    R-->>A: OK (acquired)

    B->>R: GET done:abc
    Note over A: execute handler
    R-->>B: nil (not yet marked)

    A->>R: SET done:abc
    A->>R: UNLOCK lock:abc

    B->>R: LOCK lock:abc
    R-->>B: OK (acquired!)

    Note over B: execute handler - DUPLICATE!
```
And the double check (fixed)

```mermaid
sequenceDiagram
    participant A as Thread A
    participant R as Redis
    participant B as Thread B

    Note over A,B: Double Check - Race Condition Blocked

    A->>R: GET done:abc
    R-->>A: nil

    A->>R: LOCK lock:abc
    R-->>A: OK (acquired)

    B->>R: GET done:abc
    Note over A: execute handler
    R-->>B: nil (same so far)

    A->>R: SET done:abc
    A->>R: UNLOCK lock:abc

    B->>R: LOCK lock:abc
    R-->>B: OK (acquired!)

    B->>R: GET done:abc (2nd check)
    R-->>B: "done"

    Note over B: return null - blocked
    B->>R: UNLOCK lock:abc
```
The key is that Thread B checks the done key **once more** right after acquiring the lock. Thread A has already marked it done, so B leaves without entering the business logic.

### Fixed implementation (double check)

The done key has to be checked again right after the lock is acquired.

```java
@Around("@annotation(coffeeshout.global.lock.RedisLock)")
public Object lock(ProceedingJoinPoint joinPoint) throws Throwable {
    final MethodSignature signature = (MethodSignature) joinPoint.getSignature();
    final Method method = signature.getMethod();
    final RedisLock redisLock = method.getAnnotation(RedisLock.class);

    final String lockKey = getLockKey(joinPoint, redisLock);
    final String doneKey = getDoneKey(joinPoint, redisLock);

    // step 1: quick check before acquiring the lock (performance optimization)
    if (isAlreadyProcessed(doneKey)) {
        log.debug("이미 처리된 이벤트 (스킵): doneKey={}", doneKey);
        return null;
    }

    final RLock lock = redissonClient.getLock(lockKey);

    try {
        final boolean acquired = lock.tryLock(
                redisLock.waitTime(),
                redisLock.leaseTime(),
                TimeUnit.MILLISECONDS
        );

        if (!acquired) {
            log.warn("락 획득 실패 (스킵): lockKey={}", lockKey);
            return null;
        }

        // step 2: double check after acquiring the lock (prevents the race condition)
        if (isAlreadyProcessed(doneKey)) {
            log.debug("락 획득 후 이중 체크 - 이미 처리됨 (스킵): doneKey={}", doneKey);
            return null;
        }

        // step 3: run the business logic
        final Object result = joinPoint.proceed();

        // step 4: mark as done
        markAsDone(doneKey, redisLock.doneTtl());

        return result;

    } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        throw new RuntimeException("락 획득 중 인터럽트 발생", e);
    } finally {
        if (lock.isHeldByCurrentThread()) {
            lock.unlock();
        }
    }
}
```

The done key check in step 1 is a **performance optimization**. An event that was already processed is skipped with a single `EXISTS`, without taking the lock at all. When the Stream is reread from the beginning after a restart, having dozens of already-processed events all try to acquire the lock would put needless load on Redisson.

The done key check in step 2 is what **guarantees correctness**. Since it checks again while holding the lock, it catches the case where another thread processed the event after this one passed step 1. It's the same structure as the double-checked locking pattern in Java.

The `lock.isHeldByCurrentThread()` check is there because calling `unlock()` after the leaseTime has expired and the lock was released automatically throws `IllegalMonitorStateException`.

## @Order(HIGHEST_PRECEDENCE): why it has to run before the transaction

Some event handlers also have `@Transactional` on them.

```java
@EventListener
@Transactional
@RedisLock(key = "#event.eventId()", ...)
public void handle(MiniGameFinishedEvent event) { ... }
```

At first I didn't pay attention to `@Order`. It worked, after all. But when duplicate events came in, I saw something odd in the DB connection pool monitoring: active connections briefly went up every time a duplicate event arrived.

The cause was the AOP execution order. When `@Transactional` runs before `@RedisLock`, this happens.
``
```
When @Transactional is the outer one:

  Transaction begin        ← DB connection acquired
      |
      v
  RedisLock (done key check)
      |
      +-- already processed → return null
                          ← no query was sent, but a connection was already held
```

Even when the done key check skips the event, a DB connection has already been taken. Every duplicate event uses up a connection for nothing. When the 100 entries in the Stream are reread after a restart, the 90 that were already processed each grab a DB connection and then let it go.

```java
@Order(Ordered.HIGHEST_PRECEDENCE)  // runs before the transaction (@Order default is LOWEST)
public class RedisLockAspect { ... }
```

With `HIGHEST_PRECEDENCE`, RedisLock runs first. Duplicate events are filtered out before a transaction is opened, so no DB connections are wasted.

## Where it's applied

`@RedisLock` is applied in three places.

**1. Saving mini-game results** - where the problem was first found

```java
@EventListener
@Transactional
@RedisLock(
    key = "#event.eventId()",
    lockPrefix = "minigame:result:lock:",
    donePrefix = "minigame:result:done:"
)
public void handle(MiniGameFinishedEvent event) {
    // look up room → look up mini-game → INSERT a result per player
}
```

When a mini-game ends, every player's score and rank are saved to the DB. With 4 players, that's 4 INSERTs. If this event is processed twice, each player's result goes in as two rows. I gave it the `minigame:result:` prefix to put it in its own namespace so its keys don't collide with done keys from other domains.

**2. Saving roulette status + saving the result**

```java
@RedisLock(key = "#event.eventId()", lockPrefix = "event:lock:", donePrefix = "event:done:")
public void saveRoomStatus(RouletteShowEvent event) {
    rouletteService.updateRoomStatusToRoulette(event.joinCode());
}

@RedisLock(key = "#event.eventId()", lockPrefix = "event:lock:", donePrefix = "event:done:")
public void saveRouletteResult(RouletteSpinEvent event) {
    rouletteService.saveRouletteResult(event.joinCode(), event.winner());
}
```

There are two roulette events. `RouletteShowEvent` UPDATEs the room status to `ROULETTE`, and `RouletteSpinEvent` INSERTs the person picked to pay. If `saveRouletteResult` runs twice, the same person is saved twice, and that was the problem in the very first log.

**3. Creating entities when a mini-game starts**

```java
@RedisLock(key = "#event.eventId()", lockPrefix = "event:lock:", donePrefix = "event:done:")
@Transactional
public void saveGameEntities(StartMiniGameCommandEvent event, MiniGameType miniGameType) {
    // UPDATE room status → INSERT mini-game entity → (if first game) INSERT player entities
}
```

When a game starts, the room status changes to `PLAYING`, and the mini-game and player entities are created. There's a branch (`room.isFirstStarted()`) that INSERTs player entities only for the first game, and if the event is processed twice, it returns `true` both times and the players get created twice.

## Generating eventId: UUID vs Stream Entry ID

The `eventId` used as the `@RedisLock` key is a UUID created when the event is constructed.

```java
public record RouletteSpinEvent(
    String eventId,
    Instant timestamp,
    String joinCode,
    // ...
) implements BaseEvent {

    public RouletteSpinEvent(String joinCode, String hostName, Winner winner) {
        this(
            UUID.randomUUID().toString(),  // generated by the Publisher
            Instant.now(),
            joinCode,
            // ...
        );
    }
}
```

I also considered using the Redis Stream Entry ID (in the form `1234567890-0`) instead of a UUID. Redis generates Entry IDs itself, so they're guaranteed to be unique. But the Entry ID is the **return value** of `XADD`. When the event object is created, `XADD` hasn't been called yet, so the Entry ID can't be put in the event record. Putting the returned Entry ID back into the event after `XADD` would mean breaking the event's immutability (it's a record). Having the Publisher create `eventId` when it creates the event keeps the meaning clear: this ID identifies this event.

When the event is published to Redis Stream, `eventId` is included in the JSON, and when the Consumer reads it, deserialization restores the same `eventId`. Reading the same message twice gives the same `eventId`, so the done key check filters out the second one.

## Wrap-up

To prevent duplicate processing under Redis Stream's at-least-once delivery, I designed an AOP-based idempotency structure that combines a distributed lock with a done key.

These were the main decisions.

First, the double check is required. The done key check before acquiring the lock is a performance optimization, and the check after acquiring the lock is what guarantees correctness. With only one of them, you either get a race condition or pay for lock acquisitions you didn't need.

Second, `waitTime=0`, so there's no waiting for the lock. Redisson's tryLock throws an exception on network errors instead of returning false. False means "another thread is processing it," so it gives up right away. The Redis command inside tryLock can still block for as long as Redisson's timeout setting, so I tuned the timeout to 1 second to fail fast.

Third, `@Order(HIGHEST_PRECEDENCE)` makes it run before `@Transactional`. Duplicate events are filtered out before a DB connection is taken, so connections aren't wasted.

Fourth, MAXLEN covers the limits of fromStart(). The Stream is trimmed so it doesn't grow past about 100 entries, and a restart reads at most 100. Moving to multiple instances will require migrating to a Consumer Group.
