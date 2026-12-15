---
title: "Two stages of async context propagation: separating the hop through an external broker from propagation inside thread pools"
date: 2026-03-06 05:14:41
updated: 2026-08-12 21:07:10
publish: true
tags:
  - ZZOL
  - redis
  - MDC
series: ZZOL Dev Log
---
Every user action in ZZOL goes through Redis Stream. A request that comes in over WebSocket is published to a Redis Stream, consumed by a separate thread pool, and only then does the game logic run. This setup had one problem: I couldn't follow a user request from start to finish as a single trace.

## Why distributed tracing matters

ZZOL is a real-time multiplayer game service, and the path a single user action takes through the server is not simple.

```
Client → WebSocket → Inbound Thread → Redis Stream → Consumer Thread → Business Logic → WebSocket → Client
```

When a user taps the screen in the racing game, that one action travels the whole path above and comes back. If there is a delay anywhere along the way, the user feels like "I tapped and nothing happened." The hard part is **finding where it got slow**.

Distributed tracing attaches the same traceId to every segment of this path, so you can see **which path this request took and how long each segment took** on one timeline. Search for a single traceId in Tempo and the whole thing unfolds span by span, from the WebSocket entry point through business logic to sending the response.

Without a traceId, this is what happens.

**You can't track down the cause of an incident.** Say a report comes in during a racing game that "tap responses take over 200ms." The E2E latency metric tells you there is a delay. It can't tell you whether the delay happened in the WebSocket inbound queue, in publishing to Redis Stream, while waiting for the consumer thread pool, or in the business logic itself. With a traceId, you open that request's span timeline in Tempo and can point at the bottleneck right away.

**Log tracing breaks.** Say user A's request to join a room failed. In the WebSocket inbound logs you can filter that request with `[traceId=abc123]`. The logs written on the consumer thread have no traceId, though. To find the processing logs for the same request on the consumer side, you have to match them by hand using timestamps and business fields like joinCode. When several requests are being processed at once, you can't tell which log belongs to which request.

**Error alerts aren't tied to requests.** Say an exception is thrown in a consumer and the error shows up in Sentry or the alerting system. Without a traceId, there's no way to know which user's which action caused it. You can see "an NPE happened in RoomJoinConsumer," but to connect that to "user A blew up while trying to join room B," you have to dig through the logs one by one.

ZZOL already had monitoring in place: E2E latency metrics for Redis Stream, thread pool queue depth, rate limit drop counters, and so on. I could detect that "the whole system is getting slower," but answering "where did this specific request get slow?" was impossible without distributed tracing. Metrics are aggregated data, and following the path of an individual request is what traces are for.

## The traceId doesn't show up in the logs

ZZOL already had distributed tracing set up with Micrometer Tracing, OpenTelemetry, and Tempo. The log pattern also included `%X{traceId},%X{spanId}`.

```
%d{yyyy-MM-dd HH:mm:ss} [%thread] %-5level [%X{traceId:-},%X{spanId:-}] %logger{36} - %msg%n
```

HTTP requests were logged fine. Spring Boot Actuator opens an Observation for HTTP requests automatically, and Micrometer Tracing puts the traceId into the MDC. The problem was the Redis Stream consumer thread.

```
# WebSocket inbound thread (has traceId)
2025-03-05 12:51:03 [inbound-1] INFO  [abc123,def456] RoomWebSocketController - 방 입장 요청

# Redis Stream consumer thread (no traceId)
2025-03-05 12:51:03 [redis-stream-thread-pool-concurrent1] INFO  [,] RoomJoinConsumer - 플레이어 입장 처리
```

On the consumer thread the traceId is empty. In Tempo, too, only the WebSocket inbound segment is visible, and the business logic after it disappears from the trace.

When a user says "I tapped and the response was slow," I could trace things up to the WebSocket entry point, but not the consumer side where the game logic actually runs. The segment where problems actually happen was the one I couldn't trace.

## Why it breaks

The cause is the thread boundary. Looking at ZZOL's event processing path, the thread changes at least twice.

```mermaid
sequenceDiagram
    participant C as Client
    participant W as WebSocket<br/>Inbound Thread
    participant R as Redis Stream
    participant T as ThreadPool<br/>Consumer Thread
    participant B as Business Logic

    C->>W: STOMP SEND (tap command)
    Note over W: traceId: abc123 (present in MDC)
    W->>R: XADD (publish event)
    R->>T: XREAD (consume event)
    Note over T: traceId: ??? (MDC is empty)
    T->>B: EventDispatcher.handle()
    Note over B: no traceId in logs
```

When the WebSocket inbound thread publishes an event to Redis Stream, the traceId in the MDC lives in that thread's `ThreadLocal`. The event is pulled out of Redis Stream and processed by a different thread from a `ThreadPoolTaskExecutor`. `ThreadLocal` isn't shared across threads, so the consumer thread's MDC is empty.

Spring Boot 3's `ContextPropagatingTaskDecorator` and `ContextSnapshotFactory` do solve this kind of problem, but there is a precondition: **an Observation (or Span) has to already be open on the thread at the moment the task is submitted.** Unlike Spring's `@Async`, Redis Stream's `StreamMessageListenerContainer` reads messages in a separate loop that polls the Redis connection internally. No Observation is open on that polling thread, so `ContextSnapshotFactory` has no context to capture in the first place.

## Three options

I looked at three ways to solve this.

### Option 1: leave it to Spring's automatic propagation

Spring Boot 3 provides a mechanism, through the `micrometer-context-propagation` library, that automatically propagates `ThreadLocal`-based context between threads. If you set `ContextSnapshotFactory.captureAll().wrap(runnable)` on a `TaskDecorator`, the `ThreadLocal` values at the time the task is submitted get carried over to the thread that runs it.

The catch is that there has to be some context to propagate at submit time. The Redis Stream polling thread has no Observation, and propagating an empty context does nothing. This works when the task is submitted directly from the user request thread, as with `@Async`, but when the path goes through an external system (Redis) in the middle, as with Redis Stream, automatic propagation alone doesn't solve it.

That said, the mechanism isn't useless. When the consumer thread kicks off more async work of its own (for example, generating a QR code with `@Async`), a `TaskDecorator` is needed for the restored trace context to carry over to that next thread. It can't handle the first stage of propagation, but it's needed for the second stage and beyond.

### Option 2: carry the traceId in the event payload

The publisher extracts the current thread's traceId/spanId, puts them in fields on the event object, and sends it through Redis Stream serialized as JSON. The consumer deserializes the event, reads the traceId from the field, and restores the span.

This is explicit. Whether the message goes through Redis or Kafka, if the trace information is in the payload you can restore it anywhere. It doesn't depend on the propagation mechanism of any external system.

The downside is that every event DTO needs traceId/spanId fields. With 10 events, all 10 have to change.

### Option 3: put it in the Redis Stream message headers

Spring Data Redis's `StreamRecords` supports `MapRecord`. With it, you put `traceId` and `spanId` in the message's key-value fields as separate entries, and the event DTOs stay untouched.

However, ZZOL's current `StreamPublisher` uses `ObjectRecord`, serializing the whole event to JSON and storing it as a single value. Switching to `MapRecord` would mean changing the entire serialization and deserialization setup. `onMessage()` in `RedisStreamListenerStarter`, the `ObjectMapper` configuration, and all the existing tests would be affected.

### Decision

**I went with option 2,** for three reasons.

First, it leaves the existing serialization setup alone. The `ObjectRecord`-based pipeline in `StreamPublisher` and `RedisStreamListenerStarter` stays as it is. Adding a field to the event DTOs is an additive change and doesn't break existing code.

Second, it's explicit. Since the trace information is a field on the event object, when debugging I can query messages with `XRANGE` in the Redis CLI and see the traceId right there. Putting it in headers would lose that visibility.

Third, I'm applying option 1's `TaskDecorator` anyway. After the trace is restored on the consumer thread, `ContextSnapshotFactory` handles propagation for any further async work inside it (`@Async`, outbound WebSocket, and so on). Option 2 fills the gap option 1 leaves, and the two are used together.

## Implementation: publisher side, TraceInfoExtractor

The trace context of the current thread has to be extracted when the event is created. Micrometer Tracing gives you several ways to get the current traceId, and I avoided using `Tracer.currentSpan()` directly.

There's a reason for that. `TraceInfoExtractor` is a static method called from the event DTO's constructor. `Tracer` is a Spring bean, so accessing it from a static method needs a static bridge, and that's true whether you use `ObservationRegistry` or `Tracer`, since both are Spring beans. The difference is the level of abstraction. `Tracer` is Micrometer Tracing's implementation, while `ObservationRegistry` is Spring Boot 3's higher-level abstraction that unifies tracing, metrics, and logging. Depending on `Tracer` directly couples you to the tracing implementation; depending on `ObservationRegistry` couples you to Spring's observability infrastructure. The latter is better if I later swap the tracing library or integrate with metrics. Honestly, they behave exactly the same right now, but I chose to follow Spring Boot 3's Observation model.

```java
public static TraceInfo extract() {
    try {
        final ObservationRegistry observationRegistry = ObservationRegistryProvider.getObservationRegistry();
        final Observation observation = observationRegistry.getCurrentObservation();
        final TracingContext traceContext = observation.getContext().get(TracingContext.class);
        return new TraceInfo(
                traceContext.getSpan().context().traceId(),
                traceContext.getSpan().context().spanId()
        );
    } catch (Exception e) {
        log.debug("Trace context 없음: {}", e.toString());
        return new TraceInfo("", "");
    }
}
```

`ObservationRegistryProvider` is a holder class that stores the `ObservationRegistry` in a static field when it's created as a Spring bean. It's a bridge for reaching a Spring bean from a static utility, and the pattern has clear tradeoffs: it's hard to swap out the `ObservationRegistry` in tests, and it depends on bean initialization order. I chose it anyway because the event DTOs are records, so every field has to be initialized in the constructor. I could have worked around that with a factory method or a builder, but I decided keeping the records concise was worth more.

To fix this properly, you could consider a factory method pattern where the publisher layer (a Spring bean) that publishes events injects the `TraceInfo`, instead of the event DTO constructor doing it. Since the publisher is a Spring bean, it can have `Tracer` injected and the static bridge goes away. In that case, though, creating the event and injecting the trace become separate responsibilities, and I'd lose the current convenience of "wherever an event is created, the trace gets attached automatically." I'll have to revisit this tradeoff as the number of events grows.

Returning an empty `TraceInfo` from the catch block is intentional. Creating an event in a context with no open Observation (a scheduler or a test, for example) must not blow up with an NPE. If there's no trace information, it just goes without, and when the consumer sees an empty `TraceInfo` it runs the task right away without restoring a span.

The event DTO looks like this.

```java
public record RoomJoinEvent(
        String eventId,
        TraceInfo traceInfo,
        Instant timestamp,
        String joinCode,
        String guestName
) implements BaseEvent, Traceable {

    public RoomJoinEvent(String joinCode, String guestName) {
        this(
                UUID.randomUUID().toString(),
                TraceInfoExtractor.extract(),  // capture the current traceId here
                Instant.now(),
                joinCode,
                guestName
        );
    }
}
```

The `Traceable` interface has just one method, `traceInfo()`. I kept it separate from `BaseEvent` because not every event has a trace. Events created inside the system (scheduler-driven ones, for example) may have no trace context. Forcing `traceInfo()` onto `BaseEvent` would mean filling in pointless empty values everywhere.

## Implementation: consumer side, TracerProvider

The consumer side is where the main work is. When `EventDispatcher` consumes an event, if it's a `Traceable` event it has to restore the trace context and open a span.

At first I tried putting the traceId into the MDC directly inside `EventDispatcher.handle()`. It's just `MDC.put("traceId", traceInfo.traceId())`, after all.

```java
// First attempt: manipulating MDC directly
MDC.put("traceId", traceable.traceInfo().traceId());
MDC.put("spanId", traceable.traceInfo().spanId());
try {
    consumer.accept(event);
} finally {
    MDC.clear();
}
```

With this, the traceId shows up in the logs, but not in Tempo. Putting a value in the MDC and opening a Micrometer Tracing span are two different things. The MDC is only the logging framework's `ThreadLocal` store; to send trace data to Tempo, an OpenTelemetry span has to be created. Setting the MDC by hand is only half a fix: the trace is "visible in logs but not in Tempo."

So I wrote a `TracerProvider` that creates spans through Micrometer's `Tracer` API.

```java
public void executeWithTraceContext(TraceInfo traceInfo, Runnable task, BaseEvent event) {
    if (!traceInfo.traceable()) {
        task.run();
        return;
    }
    final TraceContext context = tracer.traceContextBuilder()
            .traceId(traceInfo.traceId())
            .spanId(traceInfo.spanId())
            .sampled(true)
            .build();
    final Span span = tracer.spanBuilder()
            .name(event.getClass().getSimpleName())
            .setParent(context)
            .start();
    try (Tracer.SpanInScope spanInScope = tracer.withSpan(span)) {
        task.run();
    } catch (Throwable t) {
        span.error(t);
        throw t;
    } finally {
        span.end();
    }
}
```

Without `span.error(t)` in the `catch` block, the span shows up as healthy (green) on the Tempo dashboard. If the business logic threw an exception but the span is recorded as a success, you can't filter for just the error spans when tracking down an incident. Calling `span.error(t)` makes Tempo show the span in the error state (red), and rethrowing with `throw t` lets the outer catch in `EventDispatcher` write the error log. At first I only had `span.end()` in `finally`, and added this after realizing I couldn't filter failed events in Tempo.

Step by step, this is what the code does.

```mermaid
sequenceDiagram
    participant ED as EventDispatcher
    participant TP as TracerProvider
    participant TR as Tracer (Micrometer)
    participant MDC as MDC (SLF4J)
    participant OT as OpenTelemetry

    ED->>TP: executeWithTraceContext(traceInfo, task, event)
    TP->>TR: traceContextBuilder().traceId(abc).spanId(def).build()
    TR-->>TP: TraceContext (parent)
    TP->>TR: spanBuilder().setParent(context).start()
    TR-->>TP: Span (child of abc)
    TR->>MDC: withSpan(span) → MDC.put("traceId", abc)
    TR->>OT: Span start → registered for export to Tempo
    TP->>TP: task.run() - run business logic
    Note over MDC: every log in this section prints traceId

    alt business logic succeeds
        TP->>TR: span.end() (finally)
        TR->>OT: Span end (ok) → exported to Tempo
    else business logic throws
        TP->>TR: span.error(t) (catch)
        TP->>TR: span.end() (finally)
        TR->>OT: Span end (error) → shown in red in Tempo
    end

    TR->>MDC: MDC.remove("traceId")
```

The key piece is `tracer.withSpan(span)`. This call returns a `SpanInScope` and does two things internally: it sets traceId/spanId in the MDC, and it registers the span in the OpenTelemetry Context. Because it's wrapped in `try-with-resources`, it only applies within `task.run()` and is cleaned up automatically when the block exits. Calling `span.end()` in `finally` ends the span and sends it to Tempo.

When `traceInfo.traceable()` is false (the traceId is an empty string), no span is created and the task runs right away. Creating empty spans even for events made in contexts without an Observation would just pile up useless data in Tempo.

I used `event.getClass().getSimpleName()` for the span name so I can filter by event type when searching in Tempo. When spans show up with names like `RoomJoinEvent` or `TapCommandEvent`, it's obvious which user action they are.

## Branching in EventDispatcher

This is how I added the `Traceable` branch in `EventDispatcher.handle()`.

```java
public void handle(BaseEvent event) {
    try {
        recordLatency(event);

        final Consumer<BaseEvent> consumer = (Consumer<BaseEvent>) getConsumer(event.getClass());
        final Runnable handling = () -> consumer.accept(event);

        if (event instanceof Traceable traceable) {
            tracerProvider.executeWithTraceContext(traceable.traceInfo(), handling, event);
            return;
        }
        handling.run();

    } catch (Exception e) {
        log.error("이벤트 처리 실패: message={}", event, e);
    }
}
```

It branches with `instanceof Traceable` pattern matching. Events that aren't `Traceable` run exactly as before. It was important to add the new feature without touching the existing path. Monitoring code for metric collection already sits on this path, so the trace restoration code must not change how the existing logic behaves.

What happens if an exception is thrown inside `TracerProvider.executeWithTraceContext()`? It could come from `tracer.traceContextBuilder()` or `spanBuilder()`. In that case the outer catch in `handle()` catches it. Is it right that a failure to restore the trace turns into a failure to process the event?

This was a judgment call. Just as I isolated `recordLatency()` in its own try-catch in the monitoring post, shouldn't `executeWithTraceContext()` be isolated too? I decided **not to isolate it**, for a different reason. `recordLatency()` is purely an extra. The game has to keep running even if a metric isn't recorded. `executeWithTraceContext()`, on the other hand, wraps the execution of the business logic (`task.run()`). If this method itself fails, the business logic never ran, so logging the error in the outer catch is the correct behavior.

## TaskDecorator: setup for the second stage of propagation

As I mentioned earlier, `ContextSnapshotFactory` doesn't solve the first stage of propagation, from Redis Stream to the consumer thread. It is needed, though, for any further thread switches that happen inside the consumer thread.

ZZOL has a real case of this. When a room creation event is processed in the consumer, QR code generation runs on a separate thread via `@Async`. After `TracerProvider` restores the span on the consumer thread, the `TaskDecorator` has to capture that span at the moment the `@Async` task is submitted and carry it over to the QR code generation thread.

This is the `TaskDecorator` set on the Redis Stream thread pool.

```java
executor.setTaskDecorator(runnable -> snapshotFactory.captureAll().wrap(runnable));
```

`captureAll()` takes a snapshot of all the `ThreadLocal`-based context on the current thread (Micrometer's `ObservationThreadLocalAccessor`, the SLF4J MDC, and so on). `wrap(runnable)` creates a decorator that restores that snapshot at execution time. This one line is applied the same way to the Redis Stream pool, the `@Async` pool, and the WebSocket outbound pool.

## Results

```
# Before - no traceId on the consumer thread
[redis-stream-thread-pool-concurrent1] INFO  [,] RoomJoinConsumer - 플레이어 입장 처리

# After - traceId restored on the consumer thread
[redis-stream-thread-pool-concurrent1] INFO  [abc123,ghi789] RoomJoinConsumer - 플레이어 입장 처리
```

||Before|After|
|---|---|---|
|traceId in consumer logs|empty|same as the publisher's traceId|
|Tempo trace coverage|up to WebSocket inbound only|connected through consumer business logic|
|Second-stage propagation to `@Async`|broken|propagated by `TaskDecorator`|

## Wrap-up
![[Pasted image 20260306213049.png]]

When trace context breaks on async events that go through Redis Stream, it's a thread boundary problem and an external system problem at the same time. Spring's automatic propagation based on `ContextSnapshotFactory` works when the task is submitted directly from the user request thread, as with `@Async`, but when the path passes through an external system in the middle, as with Redis Stream, there's no context to propagate in the first place.

I got around this limit by carrying the traceId in the event payload. On the publisher side, `TraceInfoExtractor` pulls the trace information from the current Observation, and on the consumer side, `TracerProvider` restores the span through Micrometer's `Tracer` API. I used `Tracer.withSpan()` instead of manipulating the MDC directly because the trace has to reach both the logs and Tempo.

I applied `ContextSnapshotFactory` to every thread pool's `TaskDecorator` for the second stage of propagation onward. It does nothing for the first stage. For the trace restored on the consumer thread to carry on into later async work like `@Async` and outbound WebSocket, this setting is required. I think the important part was recognizing that the first and second stages use different propagation mechanisms.
