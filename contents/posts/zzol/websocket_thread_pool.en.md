---
title: "Don't size thread pools by gut feel: finding the right settings with load tests"
date: 2025-09-27 11:44:21
updated: 2026-06-13 02:40:57
publish: true
tags:
  - Woowa Tech Course
  - ZZOL
  - websocket
  - thread-pool
  - tuning
series: ZZOL Dev Log
---
I tuned the WebSocket thread pools for Coffeebbang (CoffeeShout) based on load tests. This post records how I answered "how many threads is right?" with data instead of gut feel.

## Why the thread pools needed tuning

Coffeebbang is a real-time multiplayer game service. A group of people gather in a room, play mini games, and spin a roulette to pick the one who pays. The whole game runs over WebSocket.

In Spring's WebSocket (STOMP) architecture, there are thread pools for handling messages: the **inbound channel**, which handles messages from client to server, the **outbound channel**, which handles messages from server to client, and the **Tomcat thread pool**, which manages the WebSocket connections themselves.

Spring Boot's default is 1 thread for both inbound and outbound. That's fine in development, but it's a different story when 250 people connect at once in production. If one thread has to handle hundreds of messages per second, messages pile up in the queue and responses get delayed. In a game, a delayed response is "lag," and lag makes people leave.

That doesn't mean you can just set a very high thread count, either. We run on a t4g.small instance (2 vCPUs, 2GB memory), so resources are limited. When the thread count goes far beyond the number of CPU cores, CPU contention, cache invalidation, and OS scheduler overhead add up, and performance actually gets worse. I needed to find "how far adding threads makes things faster, and where it starts to backfire."

## Setting targets

Before tuning, I set targets first, based on real production data.

|Item|Target|
|---|---|
|Concurrent users|250|
|Inbound TPS|325 (250 users × 1.3 req/s)|
|Outbound TPS|1,600 (250 users × 6.4 res/s)|
|Average response time|Under 40ms|
|Max response time|Under 100ms|

Per user, there are 0.4 requests and 0.7 responses per second on average, and up to 1.3 requests and 6.4 responses per second at peak. During the racing game, player positions are updated every frame, so response TPS is much higher than request TPS. On top of that, a room has up to 9 players, so a single request can trigger up to 9 responses (broadcasts).

## Test environment

- Instance: AWS t4g.small (2 vCPUs, 2GB RAM)
- Redis: AWS ElastiCache t4g.micro
- Load testing tool: Artillery

## Inbound thread pool tuning

The inbound channel handles client → server messages. Player actions during a game, requests to join a room, and so on are handled here.

I raised the thread count through 2, 4, 8, 16, 32, and 64 and measured max response time at 171, 373, and 513 TPS.

### Inbound max response time (ms)

|TPS|2 threads|4 threads|8 threads|16 threads|32 threads|64 threads|
|---|---|---|---|---|---|---|
|171|285|113|22|23|22|28|
|373|7,780|1,959|235|151|**113**|193|
|513|15,632|7,250|3,757|2,550|**1,747**|3,883|

Looking at 373 TPS, the closest to the 325 target, 2 threads gave 7,780ms, which is effectively unusable. Raising it to 8 brings it down to 235ms, and 32 gets it to 113ms.

What stands out here is that **it gets slower starting at 64 threads**. At 373 TPS, 32 threads gave 113ms, but 64 threads went up to 193ms. At 513 TPS, 64 threads (3,883ms) was more than twice as slow as 32 threads (1,747ms).

Running 64 threads on an instance with 2 vCPUs means a thread-to-core ratio of 32:1. Only 2 can actually run at the same time, but 64 threads are competing for the CPU. Several kinds of overhead pile up at this point. CPU contention makes each thread wait longer, CPU caches get invalidated every time threads are swapped, which increases cache misses, and the cost of the OS scheduler managing 64 threads grows too. The 32 → 64 step was where the sum of this overhead outweighed the benefit of parallelism from adding threads.

**Conclusion: 32 inbound threads.** Performance improves from 8 → 16 → 32, but from 64 on it backfires. At the target TPS (325), max response time is 113ms, close to the 100ms target.

## Outbound thread pool tuning

The outbound channel handles server → client messages. It's mostly used for broadcasts, so its TPS is higher than inbound.

I raised the thread count through 4, 8, 16, and 32 and measured at 290, 700, 1400, 2800, and 4200 TPS.

### Outbound max response time (ms)

|TPS|4 threads|8 threads|16 threads|32 threads|
|---|---|---|---|---|
|290|56|22|14|13|
|700|69|71|19|22|
|1,400|832|109|**96**|60|
|2,800|1,505|182|**92**|185|
|4,200|-|226|**109**|369|

At 1400 TPS, the closest to the 1600 target, both 16 threads (96ms) and 32 threads (60ms) meet the 100ms target. But at 2800 TPS the pattern changes: 16 threads (92ms) is faster than 32 threads (185ms). At 4200 TPS the gap grows further, 16 threads (109ms) vs 32 threads (369ms).

This is the same thing that happened with inbound, except the crossover point is lower for outbound. Inbound flipped at 64 threads, while outbound already starts to flip at 32.

My guess at the reason: outbound messages are mostly broadcasts, so each message takes little time to handle (serialize → send). The shorter each task is, the more often threads switch, and the more often CPU contention and cache invalidation happen. Even on the same 2 vCPUs, the best thread count depends on what kind of work the threads are doing.

**Conclusion: 16 outbound threads.** It stays under 100ms at the target TPS (1600) and holds up under high load (2800 to 4200 TPS).

## Tomcat thread pool and connection settings

Establishing a WebSocket connection starts with an HTTP handshake, so it depends on the Tomcat thread pool. I checked the limits with a spike test (a burst of connections over 10 seconds).

### Connection spike test (burst of connections over 10 seconds)

|Connections per second|Total connections (10s)|Max connect time (ms)|Tomcat threads|Notes|
|---|---|---|---|---|
|100|1,000|14|12|Stable|
|150|1,500|22|14|Stable|
|200|2,000|18|21|Stable|
|300|3,000|151|156|Delays start|
|400|4,000|638|200 (max)|1.4% of connections failed|
|500|5,000|1,015|200 (max)|19.2% of connections failed|

It's stable up to 200 connections per second. Delays start at 300, and at 400 Tomcat reaches its thread limit (200) and connections start failing.

I also ran a separate WebSocket connect + subscribe (5 topics) test. Ramping up slowly at 10 users per second to find the limit on total concurrent connections, **OOM happened at about 4800 connections**. That was the heap memory limit of the t4g.small.

Based on this data, I set up Tomcat as follows.

```yaml
server:
  tomcat:
    threads:
      max: 200
      min-spare: 30
    max-connections: 700
    accept-count: 300
```

**max: 200** is the maximum the spike test showed we could handle. **min-spare: 30** is there to avoid a thread creation bottleneck at cold start. In the first load tests, with min-spare at 10, thread creation became a bottleneck under sudden load.

**max-connections: 700** is the target of 250 concurrent users plus headroom. I allowed for 250 WebSocket connections plus room for HTTPS API requests. Since OOM hits at 4800, capping it well below that protects memory.

## Game thread pool

The racing game has a scheduler that updates the game state at fixed intervals each round. Its thread pool needed settings too.

I ran 100 and then 200 games at the same time with 3 threads. In both cases, every round finished without delay in 32.5 seconds. The scheduler's work is simple ("compute state → publish message"), and the actual message sending happens in the outbound thread pool, so the scheduler didn't need many threads.

**Conclusion: a fixed 3 game threads.** There's no delay even with 200 games running at once, so that's enough.

## Trial and error: slow responses at cold start

While repeating the load tests, I noticed something odd. Right after restarting the application, the first test had abnormally slow response times. A test that had been giving 109ms jumped to 6,812ms.

At first I thought it was the cost of Tomcat creating all 200 threads at once. But in earlier tests with min-spare set to 10, thread creation hadn't been a problem, so that wasn't the cause.

When I took a thread dump, most threads were BLOCKED. SockJS uses `SecureRandom` to generate session IDs, and if there isn't enough initial entropy, random number generation blocks. This is a well-known issue in Tomcat too, and it's fixed by setting a JVM option to use `/dev/urandom` or by warming up.

## Final settings

|Component|Threads|Queue size|Notes|
|---|---|---|---|
|Inbound channel|32|2,048|113ms at 373 TPS|
|Outbound channel|16|4,096|92ms at 2800 TPS|
|Tomcat (min-spare / max)|30 / 200|300 (accept-count)|max-connections 700|
|Game scheduler|3 (fixed)|1,024|OK with 200 games at once|

## Key points

- **More threads isn't always better.** On 2 vCPUs, inbound got slower from 64 threads and outbound from 32. When the thread count goes far beyond the core count, CPU contention, cache invalidation, and scheduler overhead add up and cancel out the benefit of parallelism. You have to find the point where it flips.
- **Inbound and outbound have different best thread counts.** Even on the same hardware, results differ depending on the kind of work. Longer tasks (inbound) keep benefiting from more threads, while short tasks (outbound) are more efficient with fewer threads.
- **Set targets before testing.** Instead of "keep adding threads until it gets faster," set a target response time from real traffic patterns and find the smallest thread count that meets it.
- **Test connection limits too.** Tuning only the thread pools isn't enough. You need to check memory limits (OOM), connection limits, and spikes as well before it's safe in production.
- **Don't overlook cold-start issues.** Problems that don't show up in repeated tests can show up on the first run. Take a thread dump to find the exact cause.
