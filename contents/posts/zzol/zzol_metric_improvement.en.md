---
title: "Game events were arriving 100ms late and nobody knew: adding observability to Redis Stream"
date: 2026-03-03 07:14:41
updated: 2026-08-12 21:07:10
publish: true
tags:
  - ZZOL
  - redis
  - monitoring
series: ZZOL Dev Log
---
Every real-time event in ZZOL goes through Redis Stream: joining a room, picking a card, tap commands in the racing game. But there wasn't a single metric for this pipeline. If a message arrived 100ms late, or the thread pool queue was 80% full, nobody would know. This post covers how I filled that blind spot with metrics.

## What the existing monitoring was missing

The Grafana dashboard already had CPU, memory, JVM GC, HTTP latency, the HikariCP connection pool, and WebSocket connection counts. Basic system metrics and HTTP traffic were well covered. But the main data path in ZZOL runs through Redis Stream rather than HTTP.

```
Client → WebSocket → Spring Boot → Redis Stream → EventDispatcher → Consumer → WebSocket → Client
```

A user's game action comes in over WebSocket and is published to Redis Stream. `EventDispatcher` consumes it, runs the game logic, and broadcasts the result back over WebSocket. If there is a delay anywhere on this path, the user thinks "I tapped and nothing happened." Yet nothing on this path measured time.

Put concretely, there were four problems.

First, I wasn't measuring end-to-end latency from publish to consume for Redis Stream messages. If a `TapCommandEvent` in the racing game is processed 100ms late, users feel it right away, and I had no way to detect it.

Second, I couldn't tell whether the consumer thread pool was close to saturation. There was no way to notice when events had been read from Redis but were piling up in the queue without being processed.

Third, the WebSocket rate limiter was dropping messages, and nobody was counting how many. I had nothing to go on when deciding whether the rate limit threshold (20 per second) was right.

Fourth, I didn't know how many games were running at the same time. The number of active rooms by state (READY, PLAYING, DONE) is a direct measure of system load, and I wasn't collecting it.

## Which latency to measure

There are two ways to look at "latency" in Redis Stream: latency in time and latency in space.

Latency in time is how long it takes from when a message is published to when it's consumed. This is what users feel. Latency in space is how many messages are piled up and not yet processed. This shows how saturated the system is.

I need both, but they're measured differently. Latency in time needs the publish-to-consume gap computed per event. Latency in space needs the system state polled periodically.

While reading the code I found something. The `BaseEvent` interface already had a `timestamp()` method, and every event recorded its publish time as an `Instant`. But nothing in `EventDispatcher` compared that value to the time of consumption. One added line would have been enough to measure E2E latency, and nobody had done it.

```mermaid
sequenceDiagram
    participant P as StreamPublisher
    participant R as Redis Stream
    participant D as EventDispatcher
    participant M as MetricService

    P->>R: XADD (event with timestamp=T1)
    R->>D: Message delivered
    D->>M: recordLatency(event)
    Note over M: latency = now() - event.timestamp()
    M->>M: Timer.record(latency)
    D->>D: Consumer.accept(event)
```

## E2E latency: measuring with a Timer

I created `RedisStreamLatencyMetricService` and had it record latency at the point where `EventDispatcher.handle()` is entered. It uses a Micrometer Timer.

```java
public void recordLatency(BaseEvent event) {
    if (streamLatencyTimer == null) {
        return;
    }

    if (event.timestamp() == null) {
        return;
    }

    final Duration latency = Duration.between(event.timestamp(), Instant.now());

    if (latency.isNegative()) {
        log.warn("음수 지연 감지 (clock skew 의심): eventId={}, latency={}ms",
                event.eventId(), latency.toMillis());
        return;
    }

    streamLatencyTimer.record(latency);
}
```

The negative latency check is there because of multi-instance deployments. If the publishing server and the consuming server have different clocks, `now() - timestamp` can come out negative. NTP sync should prevent that, but it's still right to have the guard. Recording negative latencies in the Timer would distort statistics like p99.

Registering the Timer with `publishPercentileHistogram()` exposes histogram buckets to Prometheus. With those, Grafana can compute p50, p95, and p99 in PromQL.

```
histogram_quantile(0.95, sum(rate(redis_stream_e2e_latency_seconds_bucket[1m])) by (le))
```

### Isolating it in EventDispatcher

Adding the `recordLatency()` call to `EventDispatcher` required one decision. If metric collection fails, should the whole event handling fail with it?

Obviously not. Metrics are a side feature. Game event handling shouldn't stop because the Timer wasn't initialized or Micrometer threw an exception internally. So I wrapped `recordLatency()` in its own try-catch to isolate it.

```java
public void handle(BaseEvent event) {
    try {
        try {
            latencyMetricService.recordLatency(event);
        } catch (Exception e) {
            log.warn("Redis Stream 지연 메트릭 기록 실패: eventId={}", event.eventId(), e);
        }

        final Consumer<BaseEvent> consumer = (Consumer<BaseEvent>) getConsumer(event.getClass());
        // ... event handling logic
    } catch (Exception e) {
        log.error("이벤트 처리 실패: message={}", event, e);
    }
}
```

The existing catch wrapped the entire event handling, so if `recordLatency()` blew up inside it, the event handling would be caught and skipped along with it. A metric failure should log a message and stop there. The game shouldn't stop.

## Backpressure metrics: why XLEN isn't lag

If E2E latency measures "how late did one message arrive," the next thing to know is "is the system keeping up with the load right now." At first I planned to use `XLEN`, the number of messages in the stream, as a lag metric. With consumer groups you'd use `XPENDING` to get the number of unprocessed messages, but ZZOL doesn't use consumer groups, so I thought `XLEN` could stand in.

That turned out to be wrong.

Looking again at how ZZOL publishes to streams, `StreamPublisher` does approximate trimming with `MAXLEN ~ 100` on `XADD`. Messages aren't removed from the stream when a consumer processes them. Old messages are trimmed at publish time instead. So no matter how fast the consumer is, `XLEN` always stays near MAXLEN. And if the consumer is completely dead and processes nothing, `XLEN` is still 100.

```
XLEN in ZZOL's architecture:

  Consumer healthy, processing fast:   XLEN = ~100
  Consumer dead, processing nothing:   XLEN = ~100
  
  --> XLEN does NOT represent "unprocessed messages"
  --> XLEN represents "current stream history size"
```

`XLEN` is the size of the recent history the stream keeps, and it says nothing about how many messages haven't been processed. It can't be used as a lag metric.

That means giving up on getting lag from the Redis side. There is another place that shows whether messages are really backing up, though: the thread pool queue inside the JVM.

If `EventDispatcher` reads a message from Redis and can't process it right away, the task piles up in the work queue of the `ThreadPoolTaskExecutor`. An empty queue means the system has room to spare. A filling queue means processing can't keep up with publishing. This is the actual backpressure.

```mermaid
graph LR
    A[Redis Stream] -->|XREAD| B[StreamMessageListenerContainer]
    B -->|submit task| C[ThreadPoolTaskExecutor Queue]
    C -->|dequeue| D[EventDispatcher.handle]
    C -.->|Gauge| E[redis.stream.threadpool.queue.size]
    D -.->|Gauge| F[redis.stream.threadpool.active.count]
    E --> G[Prometheus / Grafana]
    F --> G
```

I registered the thread pool queue depth and the active thread count as Gauges. `ThreadPoolExecutor.getQueue().size()` and `getActiveCount()` are calls inside the JVM, so they don't touch Redis at all. They're only evaluated on the Prometheus scrape interval (15 seconds), so there's no extra load either.

For reference, Micrometer's `ExecutorServiceMetrics.monitor()` collects the standard thread pool metrics, like queue size, active threads, and completed task count, in one line. This time I registered the Gauges myself so I could tag them per stream and tell which stream's pool was saturated, but if the standard metrics are enough, `ExecutorServiceMetrics` is the simpler choice.

So if `XLEN` isn't lag, why keep collecting it? To check that the stream's `MAXLEN` trimming works as expected. **I redefined it as a system health check Gauge that confirms the stream stays within its length limit, and stopped treating it as a lag metric.**
### Why the thread pool queue is the real risk signal

In ZZOL's stream config, 3 of the 5 streams (`room`, `minigame`, `racinggame`) share a thread pool named `concurrent`. This pool's queue capacity is 1024.

```yaml
redis.stream:
  thread-pools:
    concurrent: {core-size: 8, max-size: 16, queue-capacity: 1024}
  keys:
    "[room]": {thread-pool-name: concurrent}
    "[minigame]": {thread-pool-name: concurrent}
    "[racinggame]": {thread-pool-name: concurrent}
```

When 9 players mash the tap button at the same time in the racing game, events on the `racinggame` stream spike. If these events fill the concurrent pool's queue quickly, events on the `room` and `minigame` streams, which use the same pool, get delayed too. Once the queue goes past 1024, a `RejectedExecutionException` is thrown and events are lost.

Monitoring the thread pool queue depth lets me catch this before it happens. I can set a threshold like warning above 50% queue usage and critical above 80%.

## Rate limit drop counter

The WebSocket rate limiter drops messages beyond 20 per second per session. The drop is silent: the interceptor just returns `null`. As I covered in [[rate_limiting]], if a rate limiter meant to protect the server sent an error response for every excess message, it would tie up the outbound threads and defeat its own purpose.

The problem was that I didn't know how often drops were happening. To judge whether a threshold of 20 is right, I need to know the actual drop rate. A drop rate of 0.1% means the threshold has plenty of headroom, and 20% means it's catching normal users too.

I added a Micrometer Counter to `tryAcquire()` in `WebSocketRateLimiter`. It only increments when the result is false, so there's no extra cost for normal traffic.

```java
public boolean tryAcquire(String sessionId) {
    final SessionCounter counter = sessionCounters.computeIfAbsent(
            sessionId, k -> new SessionCounter(clock.millis())
    );
    boolean allowed = counter.tryAcquire(maxMessagesPerSecond, clock.millis());
    if (!allowed && rateLimitDropCounter != null) {
        rateLimitDropCounter.increment();
    }
    return allowed;
}
```

The existing `WebSocketRateLimiter` didn't take a `MeterRegistry` in its constructor. When I added the `MeterRegistry` dependency, I used constructor overloading so the existing tests wouldn't break. The two-argument constructor (`int`, `Clock`) used in tests passes null for the `MeterRegistry` internally, and if the Counter is null, the increment is skipped.

In PromQL, the drop rate looks like this.

```
sum(rate(websocket_ratelimit_dropped_total[1m]))
  / sum(rate(websocket_messages_inbound_total[1m])) * 100
```

## Active rooms by state

The last one is a domain metric. `MemoryRoomRepository` keeps rooms in memory in a `ConcurrentHashMap`. Counting them by state (READY, PLAYING, SCORE_BOARD, ROULETTE, DONE) tells me how many games are running at once.

This metric matters because it explains the others. When E2E latency suddenly spikes or the thread pool queue jumps, if the number of PLAYING rooms is going up at the same time, I can see the chain: "more concurrent games → burst of events → processing delay." Without this metric, it's hard to answer "it got slow, but why?"

I added `countByState(RoomState)` and `totalCount()` to `MemoryRoomRepository`, and registered a Gauge for each state in `RoomActiveMetricService`. There are at most a few hundred rooms, so iterating the `ConcurrentHashMap` costs microseconds per Prometheus scrape.

## Performance impact

If the monitoring code puts load on the service itself, it defeats the purpose. Here is the added cost, item by item.

||Added cost|Frequency|Impact|
|---|---|---|---|
|E2E latency (Timer)|`Instant.now()` + `Duration.between()`|Every event consumed|Nanoseconds, same pattern as the existing `WebSocketMetricService`|
|XLEN query|O(1) Redis operation|Prometheus scrape interval (15s)|~0.33 requests per second, about one GET|
|Thread pool queue query|Method call inside the JVM|Prometheus scrape interval (15s)|Zero network cost|
|Rate limit Counter|`Counter.increment()`|Only on drops|Not called for normal traffic|
|Room Gauge|`ConcurrentHashMap.values().stream()`|Prometheus scrape interval (15s)|Microseconds|

On the Prometheus TSDB side, this adds about 70 histogram buckets plus about 25 Gauge/Counter series. With 7-day retention and a 3GB limit, that's under 1% of total TSDB capacity.

If the histogram buckets become a burden, I can drop `publishPercentileHistogram()` and keep only `publishPercentiles(0.5, 0.95, 0.99)`. Client-side percentiles can't be aggregated across instances, though, so the histogram is needed once we scale out. Right now there's a single instance, so either option works.

## Results

||Before|After|
|---|---|---|
|Message latency|unmeasured|p50/p95/p99 Timer|
|Thread pool saturation|unmeasured|queue size + active count Gauge|
|Rate limit drops|unmeasured|Counter per drop|
|Active games|unmeasured|Gauge per RoomState|

Added 7 Prometheus metrics in total: `redis_stream_e2e_latency_seconds`, `redis_stream_length`, `redis_stream_threadpool_queue_size`, `redis_stream_threadpool_active_count`, `websocket_ratelimit_dropped_total`, `room_active_count`, `room_total_count`.

## Takeaways
![[Pasted image 20260305215442.png]]
Monitoring is worth more for spotting the warning signs before something breaks than for finding the cause afterward. Redis Stream E2E latency directly measures what users feel when things slow down, and thread pool queue depth is a leading indicator of lost events. Without either, I can't answer "it got slow, but why?" or "the message never arrived, and I don't know where it got dropped."

When choosing what to measure, look first at what the existing code already has. `BaseEvent.timestamp()` recorded the publish time on every event, but nothing used that value at consume time. Measuring E2E latency took one added line because I used data that was already there, without adding any new infrastructure.

Designing metrics requires understanding the structure of your own system. With `fromStart()` and `MAXLEN` trimming and no consumer groups, `XLEN` is only the size of the stream's history. If you mistake it for lag, you end up with a dashboard that says "healthy" even when the consumer is dead. Actual backpressure shows up in the thread pool queue.

Metric collection code is a side feature, and if it fails, the core business logic shouldn't go down with it. Like isolating metric recording in its own try-catch in `EventDispatcher`, it's important to keep failures in the observability layer from spreading into the business layer.

Finally, the domain metric (active rooms by state) explains what's behind the system metrics. When there's a latency spike or the queue fills up, checking whether the number of PLAYING rooms is rising at the same time answers the "why" right away. System metrics alone only show the symptom, and the domain metric is what shows the cause.
