---
title: "Not every event needs the same thread pool: choosing between ordering and throughput"
date: 2026-03-02 03:14:51
updated: 2026-08-12 21:07:10
publish: true
tags:
  - ZZOL
  - redis
  - stream
  - thread-pool
  - tuning
series: ZZOL Dev Log
---
Every real-time event in ZZOL goes through Redis Stream. Room creation, joining a room, card selection, mini-games, and racing taps: five streams, each consumed by its own listener. At first a single thread pool handled all of them. Then the nature of one particular event forced me to split the pools, and this post records how I decided which stream gets which pool.

## The five streams and what each one does

ZZOL uses five Redis Streams.

```java
public enum StreamKey {
    ROOM_BROADCAST("room"),
    ROOM_JOIN("room:join"),
    CARD_GAME_SELECT_BROADCAST("cardgame:select"),
    MINIGAME_EVENTS("minigame"),
    RACING_GAME_EVENTS("racinggame");
}
```

The events on each stream behave differently.

The `room` stream carries events such as room creation, showing the roulette, the roulette result, player list updates, ready state changes, kicks, and QR code status. The order between these events doesn't matter much. Room creation and QR code status are independent, and whether the roulette result is handled before or after a player list update, the end result is the same.

`room:join` carries only join events, and this one is different. If players A, B, and C join the same room at the same time, three `RoomJoinEvent`s are published, and those three have to be **processed in order**. The reason is that `RoomService.joinRoom()` checks the current number of players in the room and decides whether the room is full. If two events are processed at once, both can see "there's still a seat" and the room ends up over capacity.

`cardgame:select` carries card selection events. When players in the same room pick cards at the same time, several events are published, but each player's choice is independent. A picking card 1 and B picking card 3 don't interfere with each other. If the same player selects twice in quick succession, though, those two have to stay in order.

`minigame` carries mini-game start and end events. Each room runs on its own, so ordering against other rooms' events doesn't matter.

`racinggame` carries tap events from the racing game. One is published every time a player taps the screen, so it has **the highest frequency** of all, possibly dozens per second. Each tap is independent, so ordering isn't required, but they need to be processed quickly.

## At first everything ran on one pool

In the first design, every stream shared one `ThreadPoolTaskExecutor`.

```yaml
redis:
  stream:
    thread-pools:
      shared:
        core-size: 8
        max-size: 16
        queue-capacity: 1024
```

The listeners for all five streams took threads from this pool to handle events. This was fine at first. With few concurrent users and a low event rate, 8 threads were enough.

The trouble started when I added the racing game. When four players tap at the same time, dozens of `TapCommandEvent`s arrive every second. Many of the 8 threads in the shared pool got tied up with tap events, and other events on the `room` stream, which used the same pool, started to back up. While one room was racing, if another room spun the roulette or someone created a room, those events sat in the queue noticeably longer.

That's when I decided to split the thread pool. The question was what to split it by.

## A thread pool strategy per stream

### Splitting criteria: two questions

My first thought was simply to give more threads to the high-frequency stream. But adding threads for racing taps does nothing about starvation as long as `room:join` still shares the same pool. What I actually needed was **isolation between pools**, and the thread count was secondary.

I used two questions to decide which pool each stream gets.

First, **does it need ordering?** If events on a stream must be processed in order, it needs a single thread. With two or more threads, event B can be processed before event A even if A arrived first, depending on how the threads get scheduled.

Second, **is the event rate high enough to crowd out other streams?** When a high-frequency stream shares a pool with low-frequency streams, the low-frequency ones starve. A stream like that should be isolated or given its own pool.

Sorting the streams by these two questions gives this.

||Ordering Required|Ordering Not Required|
|---|---|---|
|**High Frequency**|`room:join`, `cardgame:select`|`racinggame`|
|**Low Frequency**|-|`room`, `minigame`|

The default direction is a dedicated single-thread pool for the left column (ordering required) and a shared pool for the right column (ordering not required). This matrix wasn't enough on its own, though. There was a third variable.

### The third criterion: handler execution time

A single-thread pool guarantees ordering, but it comes with a constraint: **any processing delay turns directly into a delay for the user**. With only one thread, events in the queue wait until everything ahead of them is done.

What if the `room:join` handler took 500ms because of a slow DB? With 10 events queued, the 10th user would wait 5 seconds just to get into the room. Guaranteeing order with a single thread assumes that **the handler's execution time stays extremely short**.

`joinRoom()` for `room:join` reads the room state from an in-memory store backed by `ConcurrentHashMap` and adds the player. There's no network I/O. Measured execution time is a few ms, so a single thread handles 10 events comfortably. If this handler had included an external API call or a heavy DB query, the single-thread strategy wouldn't have been an option. In that case I would have looked at processing with multiple threads and getting atomicity from a distributed lock or a Lua script.

The same goes for `cardgame:select`. `cardGameCommandService.selectCard()` takes the Room out of the same in-memory store and updates the cards on the CardGame object, which takes a few ms.

So there are two conditions for choosing a single thread: whether ordering is needed, and whether the handler runs fast enough. A single thread only works when both hold.

### Routing

This is how each stream is routed to a pool.

```mermaid
graph LR
    subgraph Redis Stream
        room["room"]
        minigame["minigame"]
        racinggame["racinggame"]
        roomjoin["room:join"]
        cardgame["cardgame:select"]
    end

    subgraph Shared Pool
        concurrent["concurrent pool<br/>(core=8, max=16)"]
    end

    subgraph Dedicated Pool 1
        dedicated1["dedicated pool<br/>(core=1, max=1)"]
    end

    subgraph Dedicated Pool 2
        dedicated2["dedicated pool<br/>(core=1, max=1)"]
    end

    subgraph Handler
        H1["RoomCreateConsumer<br/>RouletteSpinConsumer<br/>TapCommandEventConsumer<br/>..."]
        H2["RoomJoinConsumer"]
        H3["SelectCardCommandEventConsumer"]
    end

    room --> concurrent
    minigame --> concurrent
    racinggame --> concurrent
    concurrent --> H1

    roomjoin --> dedicated1
    dedicated1 --> H2

    cardgame --> dedicated2
    dedicated2 --> H3
```

For the three streams on the shared pool, 8 to 16 threads process events in parallel. The two streams with dedicated pools each get one thread that processes events in order. Since the pools are physically separate, no amount of `racinggame` tap events can affect how `room:join` is processed.

### Final configuration

```yaml
redis:
  stream:
    common-settings:
      max-length: 100
      batch-size: 10
      poll-timeout: 2s
    # shared thread pool
    thread-pools:
      concurrent:
        core-size: 8
        max-size: 16
        queue-capacity: 1024
    # per-stream settings
    keys:
      "[room]":
        thread-pool-name: concurrent        # uses the shared pool
      "[room:join]":
        thread-pool:                         # dedicated pool (single thread)
          core-size: 1
          max-size: 1
          queue-capacity: 1024
      "[cardgame:select]":
        thread-pool:                         # dedicated pool (single thread)
          core-size: 1
          max-size: 1
          queue-capacity: 1024
      "[minigame]":
        thread-pool-name: concurrent        # uses the shared pool
      "[racinggame]":
        thread-pool-name: concurrent        # uses the shared pool
```

This breaks down into three strategies.

**Dedicated single thread: `room:join`, `cardgame:select`**

These two streams get a single thread with `core-size: 1, max-size: 1`. Events are processed one at a time in the order they arrive.

As explained above, `room:join` needs a single thread to keep rooms from going over capacity. Inside `joinRoom()`, "check how many players there are, allow the join, add the player" has to happen atomically. With two threads, two requests could both read "3 of 4" and both get in, leaving 5 players in the room.

`cardgame:select` is similar. If the same player quickly selects twice, "pick card 1, then change to card 3" has to be processed in that order so the final choice is card 3. With multiple threads, the change to 3 could be processed first and the pick of 1 afterwards, leaving card 1 as the final choice.

**Shared pool: `room`, `minigame`, `racinggame`**

These three streams share the `concurrent` pool (core=8, max=16).

Events on the `room` stream (room creation, roulette, QR status, and so on) are infrequent and independent of each other. They don't need ordering, and they aren't frequent enough to crowd out other events.

The same applies to the `minigame` stream. Mini-game start and end are independent per room and infrequent.

`racinggame` is high-frequency, but I left it on the shared pool. I originally planned to give it a dedicated pool, but when I measured it, tap events took very little time to process (1 to 3ms). All the handler does is take the Room from the in-memory store and update the tap count on the RacingGame object, with no network I/O. When processing is that short, the thread goes back to the pool quickly, so it crowds out the other streams on the shared pool less. Isolating it wouldn't have bought much, so I kept it on the shared pool.

### Why isn't racinggame single-threaded?

You might ask whether `racinggame` needs ordering too. If player A tapped 10 times, shouldn't those 10 be processed in order?

The core of the tap handler is `racingGameService.tap(joinCode, playerName, tapCount)`. The event carries the **cumulative tap count**, and the server does a simple comparison: it takes the larger of the player's current tap count and the count in the event. Reordering doesn't change the final result. Even if the 10th tap event arrives before the 9th, 10 is what ends up stored. This pattern is called Last-Writer-Wins, and it stays consistent without any ordering guarantee.

## Dynamic pool registration: creating pools from yml without code changes

If thread pool settings are declared in yml, I should be able to add pools or change their settings without touching code. `RedisStreamThreadPoolConfig` handles this.

```java
@PostConstruct
public void registerThreadPools() {
    // 1. Register shared pools (under thread-pools)
    properties.threadPools().forEach((poolName, poolConfig) ->
        applicationContext.registerBean(
            String.format(BEAN_NAME, poolName),
            ThreadPoolTaskExecutor.class,
            () -> createThreadPoolExecutor(poolConfig, String.format(BEAN_NAME, poolName))
        )
    );
    // 2. Register dedicated pools (when thread-pool is declared directly under keys)
    properties.keys().entrySet().stream()
        .filter(entry -> !entry.getValue().isUseSharedThreadPool())
        .forEach(entry -> {
            applicationContext.registerBean(
                String.format(BEAN_NAME, entry.getKey()),
                ThreadPoolTaskExecutor.class,
                () -> createThreadPoolExecutor(
                    entry.getValue().threadPool(),
                    String.format(BEAN_NAME, entry.getKey())
                )
            );
        });
}
```

Beans are registered at runtime with `GenericApplicationContext.registerBean()`. Declaring `thread-pool-name: concurrent` in yml points the stream at the shared pool, and declaring settings directly under `thread-pool:` creates a dedicated pool. When a new stream is added, I add a key to the yml and declare its pool strategy. No Java code needs to change.

At first I tried registering each pool with its own `@Bean`. But with five streams that can each choose shared or dedicated, the number of combinations grew. If I have to add a `@Bean` method every time a stream is added, there's little point in having configuration at all. I decided the right structure was to write the pools declaratively in yml and have the code read it and register them dynamically.

### Guaranteeing initialization order: @DependsOn

Dynamic bean registration has one catch. Since `registerBean()` is called from `@PostConstruct`, whatever uses these beans (`RedisStreamListenerStarter`) has to be initialized **after** the thread pool beans are registered. If the order flips, you get a `NoSuchBeanDefinitionException`.

```java
@Component
@DependsOn("redisStreamThreadPoolConfig")  // thread pools must be registered first
public class RedisStreamListenerStarter {
    // ...
}
```

I first tried it without `@DependsOn`, expecting Spring to infer the dependency on its own. But beans registered via `registerBean()` in `@PostConstruct` don't make it into Spring's dependency graph. They're registered directly on the `GenericApplicationContext`, so Spring has no idea anything needs them. I added an explicit `@DependsOn` to force the initialization order.

I also considered registering them in the `BeanFactoryPostProcessor` phase. Beans registered there get their dependencies inferred like any other bean. However, `BeanFactoryPostProcessor` runs before `@ConfigurationProperties` binding, so the values from yml aren't available yet. The `@PostConstruct` plus `@DependsOn` combination was the simplest and made the intent clearest.

For reference, in the `BeanDefinitionRegistryPostProcessor` phase you can use Spring Boot's `Binder` API to read yml values straight from the `Environment`, which lets you register beans dynamically without `@ConfigurationProperties`. That approach is more "Spring-native", but at the current scale of five streams and three pools, one `@DependsOn` line is enough. If the configuration gets more complex, or several modules need to share dynamic pools, I'll consider switching then.

### Validating StreamConfig

A stream must not declare both a shared pool and a dedicated pool, because then it's unclear which one it should use.

```java
public record StreamConfig(
        String threadPoolName,
        ThreadPoolConfig threadPool,
        // ...
) {
    public StreamConfig {
        if (threadPoolName == null && threadPool == null) {
            throw new IllegalArgumentException(
                "threadPoolName 또는 threadPool 중 하나는 반드시 지정해야 합니다."
            );
        }
        if (threadPoolName != null && threadPool != null) {
            throw new IllegalArgumentException(
                "threadPoolName과 threadPool을 동시에 지정할 수 없습니다."
            );
        }
    }
}
```

The check lives in the record's compact constructor. A bad configuration fails immediately at startup, so there's no confusion at runtime about which pool a stream is using.

## How I picked queue-capacity: 1024

`queueCapacity` on `ThreadPoolTaskExecutor` is the size of the queue where events wait when all threads are busy.

### Sizing the queue

Why does queue-capacity matter for the single-thread pools (`room:join`, `cardgame:select`)? With one thread, only one event is processed at a time and everything else waits in the queue. When the queue is full, events get dropped.

This is how I arrived at 1024. At ZZOL's peak, 3 to 4 rooms run at the same time, and each room can hold up to 8 players. For `room:join`, the worst case is 4 rooms × 8 players = 32 join events arriving at once. Realistically, though, 32 people don't press the join button in the exact same millisecond. In practice the joins are spread over a few seconds.

At the current scale, a queue of 1024 is practically never going to fill up. Too large wastes memory, and too small loses events during bursts. 1024 leaves plenty of margin for the current scale, and since each `LinkedBlockingQueue` entry is a few dozen bytes, the memory cost is negligible.

The shared pool (`concurrent`) also uses 1024. With core=8 and max=16 it can process 16 events at once, and the rest go into the queue. Even with dozens of racing tap events per second, each takes 1 to 3ms, so they're handled before they pile up in the queue.

### What happens when the queue is full: rejection policy

The default rejection policy of `ThreadPoolTaskExecutor` is `AbortPolicy`. When the queue is full, it throws `RejectedExecutionException` and the event is dropped.

I decided to keep this default, for two reasons.

First, ZZOL's events are user actions during a game. They're real-time interactions like joining, picking cards, and tapping, as opposed to data such as payments or settlements. By the time the queue fills to 1024 and events are being rejected, the user experience has already gotten very bad, and at that point it's better to fail fast and let the client retry than to keep accepting more events.

Second, I considered `CallerRunsPolicy`, but it has a side effect. With `CallerRunsPolicy`, when the queue is full, the thread that submitted the event (the caller) runs it itself. Here the caller is the polling thread of `StreamMessageListenerContainer`, and if that thread gets stuck processing an event, polling stops for the other streams as well. An overload on one stream would cascade and block message delivery on the other streams.

That said, rejected events aren't lost for good. The messages are still in the Redis Stream, and if the Container restarts they are read again, as long as they're within the MAXLEN of 100. Processing is idempotent, so reprocessing is safe. I didn't keep AbortPolicy on the assumption that dropping events is acceptable. I kept it because Redis Stream already holds on to the messages, so there's no need to build a separate DLQ at the application level.

## Summary

I split the Redis Stream listener thread pools according to how each kind of event behaves.

First, streams that need ordering (`room:join`, `cardgame:select`) get a dedicated single-thread pool, because with multiple threads the processing order isn't guaranteed to match the arrival order. A single thread does turn any processing delay into a delay for the user, so this assumes the handlers run fast enough.

Second, independent streams that don't need ordering (`room`, `minigame`, `racinggame`) use the shared pool. For streams with short processing times and a moderate event rate, isolation doesn't buy much.

Third, thread pool settings are declared in yml and the code registers the pools dynamically. Adding a stream or changing a pool strategy doesn't require any Java changes. With dynamic registration, `@DependsOn` guarantees the initialization order.

Fourth, the queue rejection policy stays at the default `AbortPolicy`. Since Redis Stream keeps the messages and processing is idempotent, a separate DLQ at the application level isn't needed.
