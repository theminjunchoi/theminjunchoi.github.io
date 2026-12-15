---
title: Adding a Transactional Outbox that keeps latency at 0ms
date: 2026-03-08 01:19:31
updated: 2026-08-12 21:07:10
publish: true
tags:
  - ZZOL
  - dual-write
  - spring
  - transactional-outbox
series: ZZOL Dev Log
---
## The DB commit goes through, but the event disappears

ZZOL is a real-time multiplayer game service. Core business events such as room creation, roulette spins, and mini-game results are broadcast through Redis Stream and delivered to WebSocket clients.

The problem was in `RoomService.createRoom()`.

```java
@Transactional
public Room createRoom(String hostName) {
    final Room room = roomCommandService.saveIfAbsentRoom(joinCode, new PlayerName(hostName));

    streamPublisher.publish(StreamKey.ROOM_BROADCAST, event);  // fire straight at Redis Stream

    saveRoomEntity(joinCode.getValue());  // save to DB

    return room;
}
```

This code has two problems. First, `streamPublisher.publish()` is called before the transaction commits. If the transaction rolls back, the event is already in Redis while the DB has no data, so you get a ghost event. Second, even if the transaction commits successfully, a Redis outage or a network timeout right after the commit leaves the data in the DB while the other server instances never receive the event.

This is called the **Dual Write Problem**. You write to two stores, the DB and Redis, at the same time, and the structure gives you no way to guarantee that both succeed or both fail.

## Why the simple fixes don't work

I started with the fixes that come to mind first.

**"Why not roll back the DB when the Redis publish fails?"** Consistency holds, but availability breaks. If Redis goes down for just 30 seconds, room creation, roulette, and every mini-game stop working. I couldn't accept a design where a Redis outage directly eats into the availability of the business logic.

**"Why not put the DB and Redis in one transaction?"** Redis does not support distributed transactions (XA/2PC) with MySQL. It is physically impossible.

**"Why not use CDC, like Kafka + Debezium?"** The current infrastructure is a single MySQL and a single Redis. Bringing up a Kafka cluster and Debezium connectors would multiply the operational complexity several times over. I judged it to be overengineering.

So I had to **solve it within the current stack (Spring Boot 3.x, MySQL, Redis)**. This is where the Transactional Outbox pattern comes in.

## What the Transactional Outbox pattern is

The core idea is simple. **Instead of firing the event directly at the external system (Redis), you save it to the DB first.**

Inside the transaction that saves the business data, you also INSERT a record saying "this event needs to be published" into a separate table called `outbox_event`. Because it is the same MySQL transaction, the business data and the event record **always commit together or roll back together**. That gives you atomicity.

Then a separate worker (or listener) reads the not-yet-published records from the `outbox_event` table and publishes them to Redis Stream. When the publish succeeds, it updates the record to a "published" state.

```
Before (Dual Write):
  createRoom() → save to DB + publish to Redis  ← if only one of them fails, they diverge

After (Outbox):
  createRoom() → save to DB + save event to Outbox table (same transaction)
  Worker       → read from Outbox and publish to Redis      (separate step)
```

With this structure, the business logic keeps working even if Redis dies. Events stay safely in the Outbox table, and once Redis recovers, the backlog is published in order.

## Designing the Outbox entity

I decided what to store in the Outbox table. I kept it to the minimum, but included the columns needed for failure recovery and monitoring.

```java
@Entity
@Table(name = "outbox_event")
public class OutboxEvent {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;                    // PK for ordering (AUTO_INCREMENT)

    @Column(nullable = false, length = 50)
    private String streamKey;           // which Redis Stream to publish to

    @Column(nullable = false, columnDefinition = "TEXT")
    private String payload;             // event body (JSON)

    @Enumerated(EnumType.STRING)
    @Column(nullable = false, length = 20)
    private OutboxStatus status;        // PENDING → IN_PROGRESS → PUBLISHED

    @Column(nullable = false)
    private int retryCount;             // retry count (DEAD_LETTER after more than 10)

    @Column(nullable = false, updatable = false)
    private LocalDateTime createdAt;    // creation time (used by cleanup)

    @Column(nullable = false)
    private LocalDateTime updatedAt;    // time of last state transition (used by stale recovery)
}
```

`id` is AUTO_INCREMENT on purpose. If the Outbox poller sorts by `id`, the event publish order matches the commit order of the business transactions.

Keeping `createdAt` and `updatedAt` separate is deliberate too. The stale event recovery scheduler moves "records that have been IN_PROGRESS for more than 5 minutes" back to PENDING, and at first I used `createdAt` for that check. The trouble shows up during a long Redis outage. If the immediate AFTER_COMMIT publish fails and the worker's retries keep failing too, the event sits in PENDING for several minutes. By the time Redis recovers and the worker switches that record to IN_PROGRESS, its `createdAt` is already well past 5 minutes, so the recovery scheduler treats it as stale and puts it back to PENDING. Adding `updatedAt` and **refreshing it on every state change** makes the switch to IN_PROGRESS the reference point, which fixes the problem.

## How an event's state flows

An Outbox record goes through the following states from creation to deletion.

- **PENDING**: The state right after the event is created. It hasn't been published to Redis yet.
- **IN_PROGRESS**: A worker has picked up the event and is trying to publish it to Redis.
- **PUBLISHED**: The Redis publish succeeded. The cleanup scheduler deletes it after 24 hours.
- **DEAD_LETTER**: Publishing failed 10 or more times. Automatic retries stop and the record is monitored separately.

There are two paths through these states. Normally the immediate `AFTER_COMMIT` publish takes it straight from `PENDING → PUBLISHED` (explained below). Only during a Redis outage does it go through the worker as `PENDING → IN_PROGRESS → PUBLISHED`.

```mermaid
flowchart TD
    S(( )) -->|"record()"| P[PENDING]

    P -->|"AFTER_COMMIT<br/>immediate publish"| PUB[PUBLISHED]
    P -->|"Worker<br/>SKIP LOCKED"| IP[IN_PROGRESS]

    IP -->|"publish succeeded"| PUB
    IP -.->|"failure or stale"| P
    IP -->|"10 failures"| DL[DEAD_LETTER]

    PUB -->|"cleanup 24h"| E(( ))

    style S fill:#000,stroke:#000
    style E fill:#fff,stroke:#000
    style PUB fill:#d4edda,stroke:#28a745
    style DL fill:#f8d7da,stroke:#dc3545
```

## Designing the transaction boundary - when to send the event to Redis

Saving the event to the Outbox table is simple. What matters is how you time the relay to Redis Stream so that it happens **only after the transaction has definitely committed**.

### First attempt: polling only - route everything through the Outbox

Once the event is in the Outbox table, there are two main ways to time sending it to Redis.

**Option A: polling only.** A separate worker thread queries the Outbox table on a fixed interval (say, every 500ms), finds PENDING records, and publishes them to Redis. It is simple to implement, and since every event takes the same path, the behavior is easy to predict. The downside is a delay equal to the polling interval. Polling every 500ms adds up to 500ms of delay.

**Option B: AFTER_COMMIT + polling retry.** The moment the transaction commits, a Spring event listener tries to publish to Redis right away, and the worker retries only when that publish fails. Normally the event goes out right after the commit, so the delay is close to 0ms. The cost is that you have to manage two paths, "publish right after commit" and "polling retry on failure", which makes the implementation more complex.

|Approach|Pros|Cons|
|---|---|---|
|AFTER_COMMIT + polling retry|0ms delay normally. Polls only on failure|More implementation complexity|
|Polling only|Simple to implement. One consistent path|Up to 500ms of delay|

At first I replaced every `streamPublisher.publish()` call in the codebase with `outboxEventRecorder.record()` and went with polling only, where a worker processes everything in batches every 500ms. My reasoning was that if every event takes the same path, the behavior becomes more predictable. But when I ran the integration tests, things blew up.

### Reality check: all 7 existing tests failed

After moving every event onto the Outbox polling path, the existing integration tests broke one after another. The failures came down to three causes.

**First: conflict with the request-response pattern.** `enterRoomAsync()` fires an event at Redis Stream and then waits up to 5 seconds on a `CompletableFuture` for the consumer's result. Five seconds looks like enough to absorb a 500ms delay, but in practice it wasn't that simple. The consumer's processing time is added on top of the 500ms polling delay, and stale events published by earlier tests get processed first in the same consumer group, so the queue backs up. In the test environment these delays stacked up and sometimes went past 5 seconds.

**Second: events arriving out of order.** When `createRoom()` saves a `RoomCreateEvent` to the Outbox, it only reaches the consumer 500ms later. If `enterRoomAsync()` fires a `RoomJoinEvent` directly at Redis in the meantime, the "join room" event gets processed before the "create room" event.

**Third: noticeable lag on real-time game input.** If in-game actions such as mini-game tap events and card selection pick up a 500ms delay, the game stops being playable.

Routing every event through the Outbox was creating new problems instead of solving the original one.

### Second attempt: classify the event publish paths

I went through every `streamPublisher.publish()` call in the codebase and classified them.

|Path|DB change|Latency need|Outbox needed?|Reason|
|---|---|---|---|---|
|`createRoom()`|`saveRoomEntity()`|Immediate|**Yes**|Atomicity between the DB save and the event publish|
|`enterRoomAsync()`|None (done in the consumer)|Immediate|No|CompletableFuture request-response pattern|
|WebSocket controllers|None|Immediate|No|Real-time response to user interaction|
|Mini-game/racing input|None|Immediate|No|In-game actions where 0.1 seconds matters|
|Session events, QR codes|None|Near real-time|No|No DB atomicity needed|

The conclusion was clear. **The only path that needed the Outbox was `createRoom()`.** It is the one place where the DB state change and the event publish have to happen atomically in the same transaction.

But adding a 500ms polling delay there causes events to arrive out of order. I needed a way to keep atomicity while still guaranteeing 0ms of delay.

## Why AFTER_COMMIT - Spring's transactional event listener

At this point it helps to go over the transactional event listener that Spring provides. Spring has an annotation called `@TransactionalEventListener`. It lets you receive an event at a specific point in a transaction, and you choose the timing with the `phase` attribute.

|phase|When it runs|Notes|
|---|---|---|
|`BEFORE_COMMIT`|Just before the transaction commits|The commit hasn't happened yet, so a failure here rolls back everything. Not suitable for the Outbox: firing at Redis before the data is final in the DB leaves the Dual Write problem as it was|
|`AFTER_COMMIT`|Right after the transaction commits|Runs once the DB data is final. A failed Redis publish doesn't affect the DB data. **Suitable for immediate Outbox publishing**|
|`AFTER_ROLLBACK`|After the transaction rolls back|Used for compensating rolled-back events. Unrelated to the Outbox|
|`AFTER_COMPLETION`|After completion, whether commit or rollback|You have to tell success from failure, which makes it needlessly complicated for the Outbox|

**Why I chose `AFTER_COMMIT`**: it runs right after the transaction commits, so the Redis publish is attempted when the business data and the Outbox record are definitely saved in the DB. If the publish fails, the already committed transaction is unaffected, and since the record stays in the Outbox as PENDING, the worker retries it.

## Two-stage Outbox - immediate AFTER_COMMIT publish + polling retry

I brought back the `@TransactionalEventListener(AFTER_COMMIT)` option that I had dropped earlier because of "implementation complexity". In the first attempt I gave it up because "the behavior differs on call paths that have no transaction". Now the Outbox applies only to `createRoom()`, which definitely has `@Transactional` on it, so the problem I had worried about was gone.

Here is how it works.

```mermaid
sequenceDiagram
    participant C as createRoom()
    participant OR as OutboxEventRecorder
    participant DB as MySQL
    participant AR as AfterCommitRelay
    participant R as Redis Stream
    participant W as Worker (Fallback)

    C->>OR: record(streamKey, event)
    OR->>DB: INSERT outbox_event (PENDING)
    OR-->>C: Spring Event (OutboxSavedEvent)
    C->>DB: saveRoomEntity()
    Note over DB: TX COMMIT

    rect rgb(200, 255, 200)
        Note right of AR: ⚡ Happy Path - 0ms delay
        AR->>R: streamPublisher.publish()
        alt Redis healthy
            AR->>DB: markPublished() [REQUIRES_NEW]
        else Redis down
            Note over AR: swallow exception, stay PENDING
        end
    end

    rect rgb(255, 220, 200)
        Note right of W: 🔄 Fallback - runs only during a Redis outage
        W->>DB: query PENDING (SKIP LOCKED)
        W->>R: publish()
        W->>DB: markPublished()
    end
```

**Normally (green area):** Right after the transaction commits, the `AFTER_COMMIT` listener runs and publishes to Redis immediately. 0ms delay. On success, it moves the Outbox record to PUBLISHED.

**During a Redis outage (orange area):** If the immediate publish fails, the exception is swallowed. The Outbox record is already committed in the DB as PENDING. 500ms later the worker picks up the PENDING record and retries.

### OutboxEventRecorder - save + publish a Spring event

```java
@Component
public class OutboxEventRecorder {

    @Transactional(propagation = Propagation.REQUIRED)
    public void record(StreamKey streamKey, BaseEvent event) {
        final String payload = objectMapper.writeValueAsString(event);
        final OutboxEvent outboxEvent = OutboxEvent.create(streamKey.getRedisKey(), payload);
        outboxEventRepository.saveAndFlush(outboxEvent);

        // internal Spring event → AfterCommitRelay receives it after the transaction commits
        applicationEventPublisher.publishEvent(
            new OutboxSavedEvent(outboxEvent.getId(), streamKey.getRedisKey(), payload)
        );
    }
}
```

`saveAndFlush()` is there for a reason. With plain `save()`, `GenerationType.IDENTITY` may delay ID assignment until flush time. Since `OutboxSavedEvent` has to carry the `outboxEventId`, I flush right away to get the ID.

`Propagation.REQUIRED` is deliberate as well. `createRoom()` already has `@Transactional`, so `record()` joins that transaction. The business data (`RoomEntity`) and the Outbox record commit together. That single-transaction atomicity is the core of the Outbox pattern.

### OutboxAfterCommitRelay - publish right after the commit

```java
@Component
public class OutboxAfterCommitRelay {

    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    public void onOutboxSaved(OutboxSavedEvent savedEvent) {
        try {
            final BaseEvent baseEvent = objectMapper.readValue(
                savedEvent.payload(), BaseEvent.class);
            streamPublisher.publish(
                StreamKey.fromRedisKey(savedEvent.streamKey()), baseEvent);

            // force a new transaction with REQUIRES_NEW
            eventProcessor.markPublished(savedEvent.outboxEventId());
        } catch (Exception e) {
            // swallow the exception on failure. It stays PENDING, so the worker retries
            log.warn("Outbox 즉시 발행 실패: id={}", savedEvent.outboxEventId());
        }
    }
}
```

There are two places in this method to be careful with.

The first is the `try-catch` that swallows exceptions. An exception thrown in `AFTER_COMMIT` doesn't affect the transaction that has already committed, but catching it explicitly makes sure the failure stays contained.

The second is the transaction propagation level of `markPublished()`. Spring's `@Transactional` has an attribute called `propagation`.

- `Propagation.REQUIRED` (default): If a transaction is already in progress, join it. If not, create a new one.
- `Propagation.REQUIRES_NEW`: Always create a new transaction, ignoring any existing one.

The `AFTER_COMMIT` listener runs right after the commit, but inside Spring the original transaction's synchronization context hasn't been cleaned up yet. If you call with `REQUIRED`, Spring tries to join this "not yet cleaned up" transaction, and because that transaction has already committed, **JPA dirty checking doesn't work.** Changing an entity's fields doesn't trigger a flush, and no UPDATE query reaches the DB.

This only happens with the JPA dirty checking pattern (`findById()` → change entity state → expect a flush). If you run SQL directly with JPQL or a native query, like `UPDATE ... SET status = 'PUBLISHED'`, it skips dirty checking, so it reaches the DB even with `REQUIRED`. In this project `markPublished()` uses the dirty checking pattern, so I had to force a new transaction with `REQUIRES_NEW`.

### createRoom() - final version

```java
@Transactional
public Room createRoom(String hostName) {
    final Room room = roomCommandService.saveIfAbsentRoom(joinCode, new PlayerName(hostName));
    final BaseEvent event = new RoomCreateEvent(hostName, joinCode.getValue());

    // Outbox path: tied atomically to the DB save, published right after commit (0ms)
    outboxEventRecorder.record(StreamKey.ROOM_BROADCAST, event);

    saveRoomEntity(joinCode.getValue());
    return room;
}
```

The other event publish paths (`broadcastReady()`, `enterRoomAsync()`, mini-game input, and so on) keep publishing directly with `streamPublisher.publish()`. They don't need DB atomicity, and real-time delivery is what matters for them.

## Outbox relay worker - the mistakes in my first implementation

### Polling interval and batch settings

The worker is a fallback that only collects events whose immediate `AFTER_COMMIT` publish failed. Normally there are no PENDING events.

**Polling interval of 500ms.** I started with 100ms. That is 10 polls per second, which keeps sending pointless queries even in normal operation when there are no PENDING events. On the other hand, an interval of 1 second or more adds noticeable delay to clearing the backlog after a Redis outage recovers. At 500ms it is 2 polls per second. In normal operation each poll just hits the index and returns an empty result, so the DB load is close to nothing, and it still reacts quickly enough during recovery.

**Batch size of 50.** The busiest moment for events in this service is during a mini-game, when every player sends input at once. A room holds at most 9 players, and events peak at around 20 to 30 per second. At most about 15 events pile up during one 500ms polling cycle, so 50 leaves plenty of headroom.

**Maximum of 10 retries.** Ten retries at 500ms intervals is about 5 seconds. If Redis doesn't respond for 5 seconds straight, you can treat it as an infrastructure-level outage and not a transient network delay. At that point it makes more sense to move the event to DEAD_LETTER and send an alert than to retry forever.

### First implementation: wrapping the whole batch in @Transactional

The first worker code I wrote looked like this.

```java
@Scheduled(fixedDelay = 500)
@Transactional  // this can take the system down
public void relay() {
    List<OutboxEvent> pendingEvents = outboxEventRepository
        .findPendingEventsForUpdate(BATCH_SIZE);

    for (OutboxEvent event : pendingEvents) {
        streamPublisher.publish(...);  // Redis I/O
        event.markPublished();
    }
}
```

Because `@Transactional` wraps the whole method, the DB connection isn't returned until the method finishes. If Redis fails and `publish()` blocks until its timeout (1 second), looping over 50 events holds a single DB connection for up to 50 seconds. That is a **cascading failure where a Redis outage spreads into a DB outage**.

```mermaid
sequenceDiagram
    participant W as Worker
    participant DB as HikariCP (max 10)
    participant R as Redis (down)

    W->>DB: getConnection() [1/10]
    W->>DB: SELECT PENDING FOR UPDATE
    loop 50 events
        W->>R: publish() → timeout 1s
        Note over DB: connection held...
    end
    Note over W: 1 connection held for 50s
    Note over DB: other schedulers/requests<br/>wait for connections → Pool Exhausted
```

### Fix: fully separating the transaction from Redis I/O

I removed `@Transactional` from `relay()` and moved the DB operations into individual transactional methods on a separate component (`OutboxEventProcessor`).

```java
@Scheduled(fixedDelay = 500)
public void relay() {
    // step 1: TX-1 - PENDING → IN_PROGRESS + COMMIT (return the DB connection right away)
    final List<OutboxEvent> events = eventProcessor.fetchAndMarkInProgress(BATCH_SIZE);
    if (events.isEmpty()) return;

    for (final OutboxEvent event : events) {
        try {
            // step 2: No TX - Redis I/O (runs without a DB connection)
            final BaseEvent baseEvent = objectMapper.readValue(event.getPayload(), BaseEvent.class);
            streamPublisher.publish(StreamKey.fromRedisKey(event.getStreamKey()), baseEvent);

            // step 3: TX-2 - single-row update
            eventProcessor.markPublished(event.getId());
        } catch (Exception e) {
            eventProcessor.handleFailure(event.getId());
        }
    }
}
```

Step 1 takes a DB connection, changes the PENDING records to IN_PROGRESS, and **commits immediately to return the connection**. In the old code, `@Transactional` wrapped the whole method, so the connection was held until the Redis I/O finished. Now the connection goes back to the pool as soon as step 1 ends.

Step 2 does only Redis I/O, with no transaction. Whether the Redis timeout in this stretch is 1 second or 10 seconds, the DB connection pool is unaffected, because no DB connection is held.

Step 3 briefly takes a DB connection again to update the state. On a successful publish it sets PUBLISHED, and on failure it increments the retry count and moves the record back to PENDING. This UPDATE touches a single row, so it finishes within a few ms and returns the connection.

### What if the server dies during IN_PROGRESS?

Adding the `IN_PROGRESS` state creates a new edge case. If the server dies after the worker sets a record to `IN_PROGRESS` but before it publishes to Redis, that event is stuck in `IN_PROGRESS` forever.

A separate scheduler handles recovery. It runs every minute and moves events that have been `IN_PROGRESS` for more than 5 minutes, based on `updatedAt`, back to `PENDING`. I chose 5 minutes because the worst normal case is the Redis timeout (1 second) × a batch of 50 = 50 seconds. Five minutes leaves plenty of margin.

This recovery can cause duplicate publishes, but the consumer idempotency I had already built on `@RedisLock` absorbs them safely. The Outbox guarantees **at-least-once** delivery, and the design principle is that the consumer filters out duplicates.

## Concurrency control - preventing duplicate publishes across instances

With two or more servers, if each server's worker reads the same PENDING record at the same time, the event is published to Redis twice.

At first I wanted to use a Redisson distributed lock. But the reason for adopting the Outbox is to survive Redis outages, and handing relay concurrency control to Redis would be a circular dependency.

I chose MySQL `SELECT ... FOR UPDATE SKIP LOCKED`. This query skips rows that another transaction has already locked and takes the next ones. Each server ends up processing different records, so duplicate publishes are ruled out at the source. There are no deadlocks and no waiting.

```java
@Query(
    value = "SELECT * FROM outbox_event " +
            "WHERE status = 'PENDING' " +
            "ORDER BY id ASC " +
            "LIMIT :size " +
            "FOR UPDATE SKIP LOCKED",
    nativeQuery = true
)
List<OutboxEvent> findPendingEventsForUpdate(@Param("size") int size);
```

## Cleaning up processed records

Every day at 4 a.m., PUBLISHED records older than 24 hours are deleted. They are kept for 24 hours so failures can be traced back.

## Results

### Before

```mermaid
flowchart LR
    A[Controller / Service] -->|direct call| B[StreamPublisher]
    B -->|publish| C[Redis Stream]
    B -.->|on failure| D[event lost]
```

### After

```mermaid
flowchart TB
    subgraph Outbox_path
        A1[createRoom] -->|record| B1[OutboxEventRecorder]
        B1 -->|same TX| C1[(MySQL)]
        C1 -->|AFTER_COMMIT 0ms| D1[AfterCommitRelay]
        D1 -->|publish| E1[Redis Stream]
        D1 -.->|failure| F1[PENDING → Worker retry]
    end

    subgraph Direct_publish_path
        A2[WebSocket / mini-game] -->|publish| E2[Redis Stream]
    end

    E1 --> G[Consumer]
    E2 --> G
    G -->|RedisLock| H[idempotency]
```

- `createRoom()`: DB atomicity + immediate publish (0ms) + automatic retry during a Redis outage
- Everything else: keeps publishing directly. No impact on the real-time game
- Splitting the worker's transactions stops a Redis outage from spreading into a DB outage
- `SKIP LOCKED` prevents duplicate publishes across instances
- At-least-once + consumer idempotency = consistency across the whole system

## Wrap-up

There were five key decisions in this design.

First, **classifying the event publish paths**. I initially tried to route every event through the Outbox, and all the existing tests failed. I went through every call and separated "paths that need DB atomicity" from "paths where real-time delivery matters most". Applying the Outbox only to `createRoom()` and keeping direct publishing everywhere else was the starting point of this design.

Second, **adopting the two-stage structure of immediate AFTER_COMMIT publishing + polling retry**. I first picked polling only because of "implementation complexity", and then ran into the problems a 500ms delay causes. When it is applied only to `createRoom()`, `@Transactional` is guaranteed, so the problem I first worried about doesn't exist. Narrowing the scope is what let me bring back the option I had given up on.

Third, **separating the relay worker's transactions from Redis I/O**. I made the mistake of wrapping the whole batch in `@Transactional` and found the risk of a cascading failure. Adding the `IN_PROGRESS` state kept DB connection holding to a minimum.

Fourth, choosing MySQL `SKIP LOCKED` over a Redis lock for concurrency control. The Outbox exists to survive Redis outages, so handing relay concurrency control to Redis would create a circular dependency.

Fifth, **covering the Outbox's at-least-once behavior with consumer idempotency**. The `@RedisLock`-based idempotency logic I had already built absorbs duplicate publishes safely. The new pattern and the existing infrastructure fit together to make the whole system consistent.
