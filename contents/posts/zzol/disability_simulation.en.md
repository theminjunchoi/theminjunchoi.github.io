---
title: 'Getting rid of "a restart will fix it": testing three levels of server self-healing'
date: 2026-02-21 03:19:24
updated: 2026-08-12 21:07:10
publish: true
tags:
  - ZZOL
  - simulation
  - monitoring
series: ZZOL Dev Log
---
"Something's broken. Should I restart the server?"
Early in a service's life, most developers have seen a failure alert at least once and restarted the server almost on reflex. On a single instance, though, a forced restart means 100% downtime. This post records how I thought about solving that.

In the [[custom_health_check]] post, I designed a custom HealthIndicator and a three-level self-recovery stack. In this post, I reproduce five failure scenarios in the dev environment and record how I checked that the recovery stack behaves as intended.

## What I wanted to verify

The recovery stack from the previous post looks like this.

```
[Failure]
    |
    v
Level 0: Lettuce auto-reconnect (ms~sec outage)
    |
    v  (if Container stopped)
Level 1: Recovery container.start() (max 2 attempts)
    |
    v  (if Recovery failed)
Level 2: Docker restart (last resort)
```

The design intent is that each of the three levels steps in only for its own job and doesn't hand things up to the next level when it doesn't need to. A unit test can confirm that Recovery returns success when it calls `container.start()`. But the **whole chain**, Lettuce reconnecting → Stream Container changing state → Recovery noticing → HealthIndicator switching → Docker HEALTHCHECK reacting, can only be checked by running it on real infrastructure.

There were three questions I wanted the simulation to answer.

1. Where is the **boundary** between Level 0 (Lettuce) and Level 1 (Recovery)? How many seconds does Redis have to be down before the Stream Container stops?
2. When Recovery calls `container.start()` while Redis is still down, **what happens?**
3. During a graceful shutdown, does OUT_OF_SERVICE **actually prevent** Docker HEALTHCHECK from restarting the container?

I designed the five scenarios to answer these three questions.

## Choosing how to simulate

There are three ways to reproduce a failure.

`docker stop` sends SIGTERM to Redis and shuts it down cleanly. A TCP RST packet is delivered, so Lettuce sees the dropped connection right away. `iptables DROP` throws away every packet on the Redis port. That creates a situation where the connection is still alive but no responses come back (a network blackhole). `tc` (Traffic Control) lets you tune things like latency and packet loss rate in detail.

The scariest failure in production is a network partition. A dead process is detected quickly, but when packets are being lost and responses just stop coming, threads block until the Lettuce command timeout (60 seconds). The goal of this simulation, though, was to **verify that the Recovery → HealthIndicator → Docker HEALTHCHECK chain works**. `docker stop` cleanly reproduces the causal chain "Redis died → the Container stopped → Recovery notices." A network partition widens the scope to Lettuce timeouts and thread pool exhaustion, so I split it off as a separate topic.

## Scenario design: why these five

I designed the five scenarios so that each one pokes at one boundary condition of the recovery stack.

|Scenario|What it verifies|
|---|---|
|1. Redis down for 3s|Level 0 → Level 1 boundary. Does Recovery stay out of a short outage?|
|2. Redis down for 30s, then back|Level 1 working normally. Does Recovery restart the Container?|
|3. Redis down for 2min+|Level 1 → Level 2 handoff. After Recovery fails, is a Docker restart triggered?|
|4. Graceful Shutdown|Does OUT_OF_SERVICE prevent a Docker restart?|
|5. Redis down for 40s, then back|Resetting Recovery's consecutive failure count. If the 1st attempt fails and the 2nd succeeds, do we stay out of DOWN?|

Scenarios 1 and 2 check the boundary between Level 0 and Level 1. Scenarios 2 and 3 check the boundary between Level 1 and Level 2. Scenario 5 is a variant of scenario 3 and shows that a Recovery failure doesn't always lead to a Docker restart.

## Scenario 1: Redis down for 3s, the boundary between Level 0 and Level 1

I stopped Redis for 3 seconds and then started it again.

```bash
docker stop dev-redis && sleep 3 && docker start dev-redis
```

|Time|Event|
|---|---|
|T+0s|`docker stop dev-redis`|
|T+3s|`docker start dev-redis`|
|T+5s|Lettuce `Reconnected to dev-redis`|
|T+30s|Recovery cycle runs. `container.isRunning()` = true. No action|

Recovery didn't step in. When `docker stop` kills the Redis process, a TCP RST packet is delivered, and Lettuce tries to reconnect immediately instead of waiting for the command timeout (60 seconds). Redis was back up within 3 seconds and Lettuce finished reconnecting, so the Stream Container only hit a few temporary errors and never fell into the STOPPED state. By the time the Recovery scheduler, which runs every 30 seconds, checked, everything was already fine.

This result showed where the boundary between Level 0 and Level 1 is. When Redis is down for a few seconds, Lettuce's own reconnect is enough. For the Stream Container to actually fall into STOPPED, Redis has to stay dead for longer than Lettuce keeps trying to reconnect.

## Scenario 2: Redis down for 30s → Recovery heals it

I stopped Redis for 30 seconds and then started it again.

```bash
docker stop dev-redis
# ... wait 30s ...
docker start dev-redis
# ... wait 30s (next Recovery cycle) ...
```

|Time|Event|
|---|---|
|T+0s|`docker stop dev-redis`|
|T+1s|Lettuce `Reconnecting` repeats|
|T+~10s|Stream Container's `xRead` errors repeat → Container STOPPED|
|T+30s|`docker start dev-redis`|
|T+32s|Lettuce `Reconnected`|
|T+60s|Recovery: detects Stream Container STOPPED → `container.start()` succeeds|
|T+60s|`recoveryFailureCounts` reset. HealthIndicator stays UP|

The decisive difference from scenario 1 is between T+32s and T+60s. Lettuce reconnected at T+32s, but **the Stream Container was still STOPPED.** Lettuce only restores the Redis connection. It doesn't manage the lifecycle of `StreamMessageListenerContainer`. Once the Container has fallen into STOPPED, someone has to call `container.start()` explicitly.

This is the main reason Recovery (Level 1) exists. What Lettuce (Level 0) fixes is the connection. Resuming event consumption in the Stream Container is a separate problem, and Recovery fills that gap.

After `container.start()` succeeds, Recovery resets `recoveryFailureCounts`. Without that reset, the failure count from the previous outage would stick around, and during the next outage Recovery might try only once and give up. Recovery only looks at consecutive failures happening right now. Past outages play no part.

## Scenario 3: Redis down for a long time → Recovery fails → Docker restart

I kept Redis stopped for more than 2 minutes.

```bash
docker stop dev-redis
# ... wait 2min+ ...
```

|Time|Event|
|---|---|
|T+0s|`docker stop dev-redis`|
|T+60s|Recovery 1st: `container.start()` → fails (1/2)|
|T+90s|Recovery 2nd: `container.start()` → fails (2/2)|
|T+90s|Added to `failedRecoveryStreams` → HealthIndicator DOWN|
|T+120~180s|Docker HEALTHCHECK unhealthy 3 times in a row → container restarted|

The readiness response changed.

```json
{
  "status": "DOWN",
  "components": {
    "redisStream": {
      "status": "DOWN",
      "details": {
        "unrecoverable": ["minigame", "racinggame", "room", "room:join", "cardgame:select"],
        "action": "Internal recovery failed. Docker restart required."
      }
    }
  }
}
```

Recovery calls `container.start()` on the first attempt, but since Redis is dead, the Container stops again right after starting. The second attempt goes the same way. After two failures in a row, the HealthIndicator returns DOWN, and once Docker HEALTHCHECK sees unhealthy three times in a row, it restarts the container.

This scenario was there to confirm that Level 2 (Docker restart) **works as the last resort**. At the same time, it raises a question. If Redis is completely dead, Recovery's two attempts are wasted effort in the end. Aren't those 60 seconds a waste?

The answer comes from scenario 5. In production, "Redis goes down briefly and comes back a few dozen seconds later" is far more common than "Redis dies completely and never comes back." The 60 seconds that Recovery's two attempts buy are a bet on Redis coming back soon.

## Scenario 4: Graceful Shutdown, checking OUT_OF_SERVICE

I sent SIGTERM to start a graceful shutdown.

```bash
docker kill --signal=SIGTERM dev-app-blue
```

|Time|Event|
|---|---|
|T+0s|SIGTERM received. readiness: UP → OUT_OF_SERVICE|
|T+1s|WebSocket session draining starts|
|T+~30s|No active sessions → shutdown complete|

The readiness state becomes OUT_OF_SERVICE rather than DOWN. To see whether that difference actually matters, you have to think about what would have happened with DOWN.

If the graceful shutdown had returned DOWN, Docker HEALTHCHECK would have treated it as a failure and tried to restart. But the server is already shutting down because of SIGTERM. **The restart and the shutdown race each other.** Session draining stops, and the WebSocket connections of players in the middle of a game are cut off.

In Spring Boot, OUT_OF_SERVICE returns HTTP 503. One more decision was needed here. If Docker HEALTHCHECK uses `wget --spider`, it exits with 1 on a 503, so the container can be marked unhealthy. So I changed the HEALTHCHECK script to use `wget -qO-` and set it up to parse the `status` field from the response body instead of the HTTP status code, marking the container unhealthy only when it is `DOWN`. OUT_OF_SERVICE only means "stop sending traffic," and the server shouldn't be killed for it.

## Scenario 5: Recovery fails once → Redis comes back → 2nd attempt succeeds

This scenario answers the question from scenario 3: "aren't Recovery's two attempts a waste?"

```bash
docker stop dev-redis
# ... wait 40s (make the 1st Recovery attempt fail) ...
docker start dev-redis
# ... wait 30s (2nd Recovery cycle) ...
```

|Time|Event|
|---|---|
|T+0s|`docker stop dev-redis`|
|T+60s|Recovery 1st: fails (1/2)|
|T+70s|`docker start dev-redis`|
|T+90s|Recovery 2nd: `container.start()` → succeeds. failureCount reset|

The first Recovery attempt (T+60s) fails because Redis isn't there. But Redis came back at T+70s, and the second attempt (T+90s) succeeds. `recoveryFailureCounts` is reset to 0, so the HealthIndicator never reaches DOWN.

If `MAX_RECOVERY_ATTEMPTS` had been 1, this situation would have triggered a Docker restart. Redis was going to come back 10 seconds later, and we would have restarted the whole server anyway. On a single instance, that is 100% downtime.

There were three options for `MAX_RECOVERY_ATTEMPTS`.

```
MAX_RECOVERY_ATTEMPTS=1: Too aggressive. No room for Redis restart delay.
MAX_RECOVERY_ATTEMPTS=2: ~60s buffer. Docker restart within ~2.5 min.
MAX_RECOVERY_ATTEMPTS=3: ~90s buffer. But 3+ min total downtime if unrecoverable.
```

With 1, there is no point in having Recovery at all. With 3, an unrecoverable outage lasts more than 3 minutes. With 2, we get 60 seconds of waiting for recovery, and if it really isn't coming back, we move on to a Docker restart within about 2 minutes 30 seconds. I went with 2.

## Results

|Scenario|Recovery|HealthIndicator|Docker restart|
|---|---|---|---|
|Redis down for 3s|Not involved (Lettuce)|UP|None|
|Redis down for 30s, then back|1st attempt succeeds|UP|None|
|Redis down for 2min+|2 failures in a row|DOWN|Happened|
|Graceful Shutdown|Not involved|OUT_OF_SERVICE|None|
|Redis down for 40s, then back|1st fails, 2nd succeeds|UP|None|

Of the five scenarios, only one led to a Docker restart (Level 2). The other four were absorbed at Level 0 or Level 1.

Answers to the three questions I started with:

The boundary between Level 0 and Level 1 comes down to whether Redis is down for a few seconds or a few dozen seconds. Lettuce absorbs an outage of a few seconds, and Recovery steps in when Redis is down for tens of seconds or more and the Stream Container falls into STOPPED (scenarios 1 and 2).

If `container.start()` is called while Redis is still down, the Container stops again right after starting and the failure count goes up. But if Redis comes back before the next attempt, that attempt succeeds and the count is reset (scenarios 3 and 5).

OUT_OF_SERVICE prevents a Docker restart because the HEALTHCHECK script handles it separately from DOWN (scenario 4).

## Wrap-up

The goal of the simulation was to confirm that the recovery stack works as designed. `docker stop` is a simple method, but it was enough to check the boundary conditions and handoffs at each level.

There are still areas `docker stop` couldn't verify. During a network partition, Lettuce blocks until the command timeout (60 seconds). Checking whether the WebSocket thread pool runs dry in that window, and whether Recovery's `@Scheduled` task still runs on time on its own scheduler thread, needs a separate `iptables`-based simulation.

Another open item is that the only way for a person to know Recovery stepped in is currently the logs. When Recovery succeeds, the HealthIndicator stays UP and no Docker restart happens. A complete operations cycle is "recover automatically, and get notified that it happened." The next step is to collect the number of Recovery interventions with a Micrometer Counter and add alerts.
