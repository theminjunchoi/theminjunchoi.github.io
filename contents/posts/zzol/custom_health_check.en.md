---
title: "What belongs in a HealthIndicator: from status checks to self-healing"
date: 2026-02-19 09:14:21
updated: 2026-03-02 16:34:41
publish: true
tags:
  - ZZOL
  - health-indicator
  - spring
  - docker
series: ZZOL Dev Log
---
I added custom HealthIndicators and self-recovery logic to the ZZOL service, and split the health checks into Health Groups. This post records how I worked through a few questions: how far Spring Boot's default health check goes and where custom checks become necessary, why the application should try to recover on its own before Docker restarts it after a failure is detected, and why DOWN and OUT_OF_SERVICE need to be kept apart.

## What the default health check misses

Spring Boot Actuator reports server status through `/actuator/health`. The HealthIndicators Spring Boot registers automatically include DataSource (DB connection), Redis (PING command), and DiskSpace (free disk space). ZZOL exposed the details with `show-details: always`, and Docker HEALTHCHECK called this endpoint every 30 seconds to decide the container's state.

The problem was that this alone **couldn't detect the failures that matter in the ZZOL domain**.

There are two scenarios that pass the default health check and still cause problems for the service.

First, **when the server is in the middle of a graceful shutdown.** On deploy, ZZOL waits up to 5 minutes for all active WebSocket sessions to close. During those 5 minutes the server is alive, the DB is connected, and Redis responds. The default health check returns UP. But this server must not receive new traffic, because it's draining its existing connections. If the load balancer can't see this state, new players end up connecting to a server that's shutting down.

Second, **when a Redis Stream ListenerContainer has stopped.** ZZOL processes events asynchronously through 5 Redis Streams covering room creation, room joins, minigames, the racing game, and so on. If a `StreamMessageListenerContainer` stops because of an exception, event consumption stops. But Redis itself is still alive, so the default Redis HealthIndicator (PING) returns UP. The DB is fine too. But a server that has stopped consuming events has effectively lost half its features.

## First decision: what goes into a HealthIndicator?

At first I tried to put "everything that could cause trouble for the service" into HealthIndicators. DOWN if the WebSocket session count suddenly drops to 0, DOWN if DB connection pool usage goes over 90%, and so on.

But I had overlooked one important constraint: **when Docker HEALTHCHECK gets DOWN, the container is restarted.** So a HealthIndicator shouldn't be judging "is this state abnormal?" It should be judging **"would restarting this server fix the problem?"**

A WebSocket session count of 0 isn't something a restart fixes. It just means no clients are connected. High DB connection pool usage does drop for a moment after a restart, but if the underlying cause (a slow query, for example) isn't fixed, it climbs right back up after the restart. Things like these belong in **alerting**, not in a HealthIndicator.

With that rule, it becomes clear what should go into a HealthIndicator.

|State|Fixed by restart?|Put in HealthIndicator?|
|---|---|---|
|Redis Stream Container stopped|Yes. Restart recreates the container|Yes|
|Graceful shutdown in progress|Needs traffic blocked, not a restart|Yes (but as OUT_OF_SERVICE, not DOWN)|
|WebSocket sessions drop sharply|Restart doesn't fix it|No. Handled by alerting|
|DB connection pool exhausted|Only relieved temporarily|No. Handled by alerting|

## Second decision: why DOWN and OUT_OF_SERVICE are different

When a Redis Stream Container stops, the indicator returns DOWN. During a graceful shutdown, it returns OUT_OF_SERVICE. Both mean "don't send traffic to this server," so why distinguish them?

**DOWN means "failure."** When Docker HEALTHCHECK gets DOWN several times in a row (as many as `retries`), it restarts the container. A stopped Redis Stream Container is a failure, and a restart can fix it, so DOWN is correct.

**OUT_OF_SERVICE means "intentionally out of service."** A graceful shutdown is a deliberate shutdown for a deploy. Restarting the container in this state interrupts session draining and forcibly cuts the WebSocket connections of players in the middle of a game. That defeats the purpose of implementing graceful shutdown in the first place.

```
Redis Stream Container stopped → DOWN → Docker restarts → Container recovered ✓
Graceful Shutdown in progress → OUT_OF_SERVICE → Docker does NOT restart → Session draining continues ✓
```

I first used DOWN for graceful shutdown too, and that's how I found this problem. Once the graceful shutdown started, Docker treated it as a failure and tried to restart the container while the server was shutting down, so the restart and the shutdown collided. With OUT_OF_SERVICE, Docker HEALTHCHECK doesn't treat the state as unhealthy, and the load balancer can still take the instance out of traffic distribution.

That said, this behavior depends on how the Docker HEALTHCHECK is configured. Docker's HEALTHCHECK only distinguishes healthy from unhealthy and doesn't interpret HTTP status codes itself. If `wget --spider` gets a 503 (the default HTTP status for OUT_OF_SERVICE) instead of a 200, it exits with 1, so from Docker's point of view the container can end up marked unhealthy. This has to be handled in the load balancer's (ALB, etc.) health check settings by configuring it to treat only 200 as healthy.

## Third decision: is a restart really the first option?

In the initial design, a stopped Redis Stream Container immediately returned DOWN so that Docker would restart the container. Then an important point came up in code review.

**"In a single-instance setup, restarting the container means 100% downtime. If a ListenerContainer stopped because of an exception, shouldn't you first implement fallback logic that restarts just that container bean instead of killing the whole server?"**

It was a fair point. Restarting the entire server because one container stopped is overkill. A forced restart by external infrastructure (Docker) should always be the last resort.

Applying that principle, I redesigned the recovery flow into 3 stages.

```
Container stopped
       |
       v
[1] Recovery: try container.start() (every 30 seconds)
       |
    Success? ──→ Back to normal. HealthIndicator reports UP.
       |
       no
       |
       v
[2] Recovery: retry (up to 2 times)
       |
    Success? ──→ Back to normal
       |
       no
       |
       v
[3] HealthIndicator: return DOWN → Docker restart (last resort)
```

There was one important design decision here: **the recovery logic must not run inside the HealthIndicator.** A HealthIndicator's job is to report state, and fixing state isn't part of it. Docker calls the health check every 30 seconds, and if every call has a side effect, the responsibilities get mixed together.

So I split it into two components.

`RedisStreamContainerRecovery` is a scheduled task that runs every 30 seconds. It watches the state of every container and calls `start()` on any container that has stopped. After 2 consecutive failures, it marks the stream as unrecoverable.

`RedisStreamHealthIndicator` only reads Recovery's results and reports them. If any stream has been marked unrecoverable, it returns DOWN.

```java
// Recovery: watches state and tries to recover (writes)
@Scheduled(fixedDelay = 30_000, initialDelay = 60_000)
public void checkAndRecover() {
    for (String streamKey : STREAM_KEYS) {
        StreamMessageListenerContainer<?, ?> container = getContainer(streamKey);

        if (container.isRunning()) {
            recoveryFailureCounts.remove(streamKey);
            failedRecoveryStreams.remove(streamKey);
            continue;
        }

        // Stopped container → try start()
        container.start();

        if (!container.isRunning()) {
            int failCount = recoveryFailureCounts.merge(streamKey, 1, Integer::sum);
            if (failCount >= MAX_RECOVERY_ATTEMPTS) {
                failedRecoveryStreams.add(streamKey);  // give up on recovery
            }
        }
    }
}
```

```java
// HealthIndicator: only reads Recovery's results (read-only)
@Override
public Health health() {
    if (containerRecovery.hasUnrecoverableStreams()) {
        return Health.down()
                .withDetail("unrecoverable", containerRecovery.getFailedRecoveryStreams())
                .withDetail("action", "Internal recovery failed. Docker restart required.")
                .build();
    }
    return Health.up().withDetails(details).build();
}
```

While Recovery is trying to recover, the HealthIndicator returns UP even if the container is STOPPED. Recovery is still happening inside the app, so it isn't time for Docker to step in yet. Only after 2 consecutive failures confirm the stream as unrecoverable does it return DOWN, which triggers a Docker restart as the last resort.
### A common misunderstanding: if Redis is the problem, shouldn't Redis be restarted?

This is a question I got a lot while running failure simulations: "Redis is the cause, so why restart the app container? Shouldn't you restart the Redis container?"

I thought the same at first. If Redis dies, Redis is what needs to come back. But when I ran the simulations, the problem turned out to have a different structure.

When Redis goes down briefly and comes back, Lettuce (the Redis client) recovers the connection automatically. Up to that point there's no problem. The problem is that **once a Redis Stream `StreamMessageListenerContainer` falls into the STOPPED state, it doesn't come back on its own even after the Lettuce connection recovers**. Lettuce is the client that manages the Redis connection, and `StreamMessageListenerContainer` is a Spring bean that subscribes to events over that connection. Connection recovery and the bean's lifecycle are separate concerns.

So what Recovery does isn't bringing Redis back. It **calls `start()` on a Spring bean (`StreamMessageListenerContainer`) that is still in the STOPPED state even though Redis is already alive**. The same goes for the Docker restart. It doesn't restart the Redis container. It restarts the app container so that every Spring bean is recreated from its initial state.

What about when Redis itself is the problem? If Redis is completely dead, or swapping because it's out of memory, or an AOF rewrite is taking far too long, restarting the app won't fix it. A person has to find the cause and deal with it. That area is covered by Alert Rules, not HealthIndicators. HealthIndicators cover "problems the app can recover from automatically," and Alert Rules cover "problems a person has to step in for."

```
Redis failure
    |
    +-- Problem inside the app (Container STOPPED)
    |     -> Recovery calls container.start()
    |     -> If that fails, Docker restarts the app
    |
    +-- Problem with Redis itself (process dead, OOM, etc.)
          -> Alert Rules notify a person
          -> The person finds the cause and fixes it
```
## Fourth decision: why split Health Groups?

Spring Boot Actuator has a Health Group feature. You can create several groups under the single `/actuator/health`.

```yaml
management:
  endpoint:
    health:
      group:
        liveness:
          include: "ping"
        readiness:
          include: "db,redis,gracefulShutdown,redisStream"
```

**Liveness** (`/actuator/health/liveness`) only answers "is this process alive?" A PING is enough. It only checks whether the JVM has died or stopped responding.

**Readiness** (`/actuator/health/readiness`) answers "is this server ready to take traffic?" It checks the DB connection, the Redis connection, the graceful shutdown state, and the Redis Stream Container state.

This split matters because **Docker HEALTHCHECK and the load balancer care about different things**. Docker has to decide whether to restart the container, and the load balancer has to decide whether to send traffic to the instance. If one endpoint is used to decide both, you can get behavior you didn't intend.

In ZZOL, I set Docker HEALTHCHECK to use the readiness endpoint. The reason is simple. It's currently a single instance, so the liveness check alone isn't enough, and I judged that a readiness-level check is a better fit for deciding whether to restart the container. If it moves to multiple instances behind a load balancer, Docker can use liveness and the load balancer can use readiness.

## Result: the /actuator/health/readiness response

After the change, the readiness endpoint responds with this structure.

```json
{
  "status": "UP",
  "components": {
    "db": { "status": "UP" },
    "redis": { "status": "UP" },
    "gracefulShutdown": { "status": "UP" },
    "redisStream": {
      "status": "UP",
      "details": {
        "room": "RUNNING",
        "room:join": "RUNNING",
        "cardgame:select": "RUNNING",
        "minigame": "RUNNING",
        "racinggame": "RUNNING"
      }
    }
  }
}
```

Compared with using only the default health check, it can now also detect whether a graceful shutdown is in progress and the state of Redis Stream event processing.

|Before|After|
|---|---|
|Checks only DB connection, Redis PING, disk|+ graceful shutdown state, Redis Stream Container state|
|UP even during shutdown → new traffic comes in|OUT_OF_SERVICE during shutdown → traffic blocked|
|Server restarts as soon as a Stream Container stops|2 internal recovery attempts → restart only if they fail|
|Single endpoint|Separate liveness/readiness groups|

## Summary

The rule for what goes into a HealthIndicator was "can a restart fix it?" For problems a restart fixes, the HealthIndicator returns DOWN to trigger automatic recovery. For problems a restart doesn't fix, a person has to be told through alerting. And an intentional stop of service (graceful shutdown) has to be expressed as OUT_OF_SERVICE, neither DOWN nor UP, so that the restart and the shutdown don't collide.

Even so, a Docker restart has to be the last resort. On a single instance, restarting the container means 100% downtime. The right staged recovery strategy is to try recovering inside the application first and allow a restart by external infrastructure only when that fails.
