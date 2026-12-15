---
title: An efficient server self-protection strategy for ZZOL
date: 2026-02-18 12:13:51
updated: 2026-08-12 21:07:10
publish: true
tags:
  - ZZOL
  - traffic
  - nginx
  - websocket
series: ZZOL Dev Log
---
I added rate limiting to ZZOL. This post goes beyond "let's limit requests" and records how I reasoned about it: why HTTP and WebSocket need different strategies even though both are about protecting the same server, and why each setting has the value it does.

## Why the server needed to protect itself

ZZOL is a real-time multiplayer game service. A team gets together at lunch, plays mini-games, and uses a roulette to pick who pays. Usage is extremely concentrated: between 12:50 and 1:10, people across the whole company connect at the same time, and room creation, joining, and game starts all happen at once within those 20 minutes.

Everything I had built so far was about "running well when the server is healthy." I tuned thread pools to optimize throughput, isolated failures in external dependencies with circuit breakers, and protected sessions during deploys with Graceful Shutdown. But there was one scenario I had no answer for.

**What do we do when more traffic comes in than the server itself can handle?**

A single call to the room creation API (`POST /rooms`) stores room data in Redis, inserts into the DB, generates a QR code asynchronously, and publishes an event to Redis Stream. It's not a cheap API. Call it 100 times a second and server resources run out quickly. WebSocket is the same. If one session fires hundreds of STOMP messages per second, the inbound channel's thread pool gets tied up and messages from normal users are delayed.

## First decision: where to limit

The first decision I made for rate limiting was where to put the limit.

At first I wanted to handle everything in the application. Resilience4j already has a RateLimiter module, so it seemed like I could apply it consistently to both the HTTP API and WebSocket. But there was a problem. Rate limiting in the application means **rejecting a request after it has already taken a Tomcat thread**.

Take `POST /rooms`. A request that reaches the application is already holding a servlet thread. Even if the rate limiter rejects it, there's still the cost of going through Spring's filter chain, parsing the request, and building and sending back a 429 response. If 1000 malicious requests come in, 1000 threads are tied up "in order to reject them." The goal is to protect the server, but the act of protecting it puts load on the server.

If Nginx cuts them off first, that cost is zero. The traffic never reaches the app server at all.

Then could Nginx handle WebSocket messages too? The answer is **no.** What Nginx can limit stops at the WebSocket handshake (the HTTP Upgrade request). After the handshake, it's just a TCP stream, and Nginx can't parse the STOMP frames going over it. Only an application that understands STOMP can tell "whether this message is a game action, and how many per second are being sent."

So it came out like this.

```
Client → Nginx (HTTP Rate Limit) → Spring Boot (WebSocket Msg Rate Limit)
           |                              |
           +-- IP-based                    +-- session-based
           +-- per-request limit           +-- per-message limit
           +-- blocking cost: near 0       +-- needs business context
```

|What is limited|Nginx|Application|
|---|---|---|
|HTTP API request rate|Possible, handled here|Not needed|
|WebSocket handshake rate|Possible, handled here|Not needed|
|WebSocket message rate|Not possible|**Only possible here**|

## Nginx rate limiting: how I chose the values

I set up per-API rate limiting with Nginx's `limit_req_zone`. The config syntax is less important here than **why each value is what it is**.

### Room creation API - rate=2r/s, burst=4

ZZOL's usage pattern is "a team makes one room at lunch and plays a round." There's no reason for one person to create more than 2 rooms per second. burst=4 allows for a client mashing the button because of network latency.

### Room join API - rate=5r/s, burst=10

I set this one looser than room creation on purpose. When people are on the same company Wi-Fi, several teammates show up under the same IP. burst=10 is there to allow a full room (9 people) to join at almost the same moment.

### WebSocket handshake - rate=3r/s, burst=5

A WebSocket connection stays open once it's established. Trying to handshake more than 3 times per second is either abnormal or a SockJS fallback reconnect storm.

### Response code: 429 instead of 503

Nginx's default response when the rate limit is exceeded is 503 (Service Unavailable). I changed it to 429 (Too Many Requests). 503 means "the server is down," and 429 means "you sent too many." When a client gets a 429, it knows its own request rate is the problem and can back off its retries. Client-side error handling only works properly when the response code means the right thing.

## Second decision: choosing the WebSocket rate limiter algorithm

### Why Fixed Window

Rate limiting algorithms include Fixed Window, Sliding Window Log, Token Bucket, and others. Each has different tradeoffs.

|Approach|Pros|Cons|
|---|---|---|
|Fixed Window|Simple to implement, O(1) memory per session|Bursts of 2×limit possible at window boundaries|
|Sliding Window Log|Blocks bursts completely|Stores request history, O(N) memory|
|Token Bucket|Softens bursts + guarantees average rate|Implementation complexity|

I chose Fixed Window. It has a known limit: at a window boundary (for example between t=0.999s and t=1.000s), 2×limit messages can get through in a burst. But I had to ask whether that is a real threat for this service.

In ZZOL's load test measurements, the highest per-second request rate for a single normal user was 1.3. With the rate limit at 20, the difference in server load between 40 messages and 20 messages getting through at a boundary is negligible. Sliding Window, on the other hand, has to store a timestamp for every message, and during a racing game we'd pay that cost on dozens of messages per second. At this service's scale, I judged that the precision of Sliding Window was more than we needed.

### Why Lazy Reset

A typical Fixed Window implementation runs a scheduler every second to reset every session's counter. With 250 concurrent users, that's 250 counters walked every second. It isn't expensive right now, but the design isn't clean. The scheduler runs even when there are 0 connections, and it touches sessions that aren't sending any messages every second.

Instead I used Lazy Reset. When `tryAcquire()` is called, it only checks "has 1 second passed since the start of the last window?" and resets at that point if so. A session that isn't sending messages costs nothing. Since the reset timing is driven by message arrival, no separate scheduler is needed.

```java
synchronized boolean tryAcquire(int limit, long now) {
    lastAccessTime = now;

    // reset when the window has expired (Lazy Reset)
    if (now - windowStart >= 1000) {
        count = 0;
        windowStart = now;
    }

    return ++count <= limit;
}
```

### Third decision: the race condition and synchronized

The first implementation used `AtomicInteger` and `AtomicLong`. Each field's operations were atomic, so I assumed there would be no concurrency problem. But code review found one.

`clientInboundChannel` runs on a thread pool. Two SEND messages from the same session can run `tryAcquire` at the same time on different threads. "Check window expiry → reset → increment count" is split into three steps, so even though `AtomicInteger`/`AtomicLong` protect each operation individually, they can't bind the three steps into a single critical section.

```
Thread A: window expiry check → false (skip reset)
Thread B: window expiry check → true  (just expired)
Thread B: count = 0, windowStart = now
Thread A: ++count → 1  ← a request that should have been rejected in the old window leaks into the new one
```

A request that should have been rejected in the previous window uses up a slot in the new window, and the rate limit gets bypassed.

To fix it, I went with `synchronized` + primitive fields. `SessionCounter` is a per-session instance, so even with `synchronized`, lock contention is limited to that session. Processing a message for session A never blocks session B. I also considered a lock-free approach based on CAS (Compare-And-Swap), but with per-session locks there's almost no contention, so there was no reason to make the code more complex.

## Fourth decision: should we send an error when the limit is exceeded?

There were two options for handling messages over the rate limit.

The first was to send the client an error message. Sending a "rate limit exceeded" error as a STOMP error frame lets the client see what's happening and slow down.

The second was to drop the message silently. If the interceptor returns `null`, the message is discarded and the client gets no response.

**I chose the second.** The reason comes from the goal of protecting the server. When dozens to hundreds of abnormal messages arrive per second, sending an error response for every one of them ties up the outbound thread pool with error responses. Rate limiting is there to protect the server, so if it adds load to the server, it defeats its own purpose.

Realistically, a normal user won't hit the rate limit. With a usage pattern that peaks at 1.3 per second, you'd need a script to hit a limit of 20. There's no need to send a script a polite error message.

## Designing the interceptor chain

I implemented the rate limiter as its own interceptor, separate from the existing metric collection interceptor. Metric collection and rate limiting have different responsibilities, and their execution order matters.

```
StompPrincipalInterceptor → WebSocketRateLimitInterceptor → WebSocketInboundMetricInterceptor
```

The Principal has to be set first so the rate limiter can identify the session, and messages filtered out by the rate limit must not show up in metrics. If blocked messages were counted in metrics, the actual throughput numbers would be distorted. That's why the rate limiter has to come before metric collection.

## Wrap-up

I implemented rate limiting for server self-protection in two layers.

|Category|HTTP API|WebSocket messages|
|---|---|---|
|Where it's limited|Nginx|Spring interceptor|
|Limit key|IP-based|Session-based|
|Blocking cost|Near 0 (blocked before reaching the app)|Cost of running the interceptor|
|Behavior when exceeded|429 response|Message dropped (no response)|

The goal was the same, "protect the server," but the protocol differences between HTTP and WebSocket meant the strategies had to differ. HTTP is request-response, so it's efficient to cut requests off at the front. WebSocket is a stream of messages over a long-lived connection, so it has to be handled in the application, which can parse what's in the messages.

Every setting came from the domain's usage pattern and load test data. "A team makes one room at lunch and plays a round" is normal use, and anything outside that range is abnormal. The core of rate limiting here was defining that boundary from data.
