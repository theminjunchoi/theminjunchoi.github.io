---
title: Why a WebSocket service needs graceful shutdown, and how I built it
date: 2025-12-29 11:54:21
updated: 2026-03-02 16:28:57
publish: true
tags:
  - ZZOL
  - websocket
  - graceful-shutdown
series: ZZOL Dev Log
---
I implemented graceful shutdown for the ZZOL service. This post is less about "let's turn the server off safely" and more about how to protect the sessions of users who are in the middle of a game on a WebSocket-based real-time game service. It records the whole process, from the OS's SIGTERM signal to Spring's SmartLifecycle to draining WebSocket sessions.

## Why graceful shutdown is needed

ZZOL is a real-time multiplayer game service. Several people connect over WebSocket, play minigames, and then, based on the results, a roulette picks the one who pays. The key point is that **every part of a game depends on the WebSocket connection**.

What happens when the server restarts? On a typical HTTP API server, the request-response cycle is short, so you only need to finish the requests already in progress. A WebSocket service is different. A persistent connection stays open between client and server, and game state is synchronized in real time over that connection.

If you kill the server immediately (kill -9), this is what happens.

```
Before Graceful Shutdown (kill -9)
===========================================

  Player A --WebSocket--> [Server]
  Player B --WebSocket-->    |     <-- racing game in progress
  Player C --WebSocket-->    |
                             |
                          kill -9
                             |
                             v
  Player A --WebSocket--X  DEAD
  Player B --WebSocket--X   (all connections lost)
  Player C --WebSocket--X   (game state lost)

  Result: Game interrupted, players see error
```

If five people are playing the racing game and the server suddenly dies, all five WebSocket connections drop and the game state is lost. The clients just get an error saying the connection was cut, with no warning. One round of the racing game in ZZOL takes about 30 seconds. If a deploy happens to land in the middle of a game, the whole game in progress is thrown away because the server couldn't wait a mere 30 seconds.

Deploys happen regularly. Every new feature and every bug fix means restarting the server, and users in the middle of a game shouldn't be hurt by that each time.

Graceful shutdown has to solve three problems.

First, **it has to wait until the games in progress finish.** Even after the server receives the shutdown signal, the process has to stay alive until all active WebSocket sessions are cleaned up.

Second, **it must not accept new connections while shutting down.** If a new player connects after graceful shutdown has started, we'd have to wait for that player's game to start and then finish too. Shutdown time only becomes predictable if we drain existing connections and block new ones.

Third, **it can't wait forever.** A client might never disconnect, or something unexpected might happen. A timeout is needed.

## From shutdown signal to process exit: the full flow

To understand graceful shutdown as a whole, you need to know what happens, in order, from the OS level up to the Spring level.

### Step 1: OS → JVM (SIGTERM)

When the server is stopped during a deploy, the operating system sends the process a **SIGTERM (15)** signal. `docker stop`, `kill`, and AWS CodeDeploy's stop command all use SIGTERM.

```
OS sends SIGTERM (signal 15) to JVM process
    |
    v
JVM catches SIGTERM via shutdown hook
    |
    v
JVM begins shutdown sequence
```

SIGTERM asks the process to shut down; it doesn't force it. It gives the process time to receive the signal and do its cleanup. SIGKILL (9), on the other hand, is a forced kill the process can't handle. With `kill -9`, the JVM dies immediately without cleaning anything up.

When the JVM receives SIGTERM, it runs its registered **shutdown hooks**. Spring Boot registers its own shutdown logic as one of these hooks.

### Step 2: JVM → Spring (closing the ApplicationContext)

When the JVM's shutdown hook runs, Spring's `ApplicationContext` begins its shutdown procedure.

```
JVM Shutdown Hook triggered
    |
    v
Spring ApplicationContext.close()
    |
    v
SmartLifecycle beans stop (ordered by phase, highest first)
    |
    +-- Phase MAX_VALUE (highest = stops first)
    |     |
    |     v
    |   WebSocketGracefulShutdownHandler.stop()
    |     -> set shuttingDown = true
    |     -> reject new WebSocket connections
    |     -> wait for active sessions to drain
    |     -> timeout after 5 minutes
    |
    +-- Phase 0 (default)
    |     |
    |     v
    |   Tomcat connector paused
    |     -> stop accepting new HTTP requests
    |     -> wait for in-flight requests
    |
    +-- Bean destruction
          |
          v
        ThreadPoolTaskExecutor.shutdown()
        ThreadPoolTaskScheduler.shutdown()
        DataSource connections closed
        Redis connections closed
```

The key here is the **phase value of SmartLifecycle**. The higher the phase, the earlier `stop()` is called. I set the phase of `WebSocketGracefulShutdownHandler` to `Integer.MAX_VALUE` because WebSocket session draining has to start **first of all**.

Why first? While cleaning up WebSocket sessions, we may need to access Redis to update room state and save game results to the DB. If the Redis or DB connections close first, the session cleanup throws exceptions. So the order has to be: start WebSocket draining first, and close infrastructure resources only after every session has been cleaned up.

### Step 3: Spring → WebSocket (session draining)

Spring's graceful shutdown setting (`server.shutdown: graceful`) targets Tomcat's HTTP request handling. **WebSocket connections are not covered by this mechanism.** An HTTP request is done once its request-response cycle ends, but a WebSocket connection stays open.

So I had to implement WebSocket session draining myself.

```
WebSocketGracefulShutdownHandler.stop()
    |
    v
Check active WebSocket sessions
    |
    +-- sessions == 0
    |     -> shutdown immediately
    |
    +-- sessions > 0
          |
          v
        Set shuttingDown = true
          |
          +-- ShutdownAwareHandshakeInterceptor
          |     rejects new WebSocket handshakes
          |
          v
        Schedule status check (every 5s)
          |
          v
        Wait on CompletableFuture
          |
          +-- All sessions closed naturally
          |     -> complete future -> shutdown done
          |
          +-- Timeout (5 minutes)
                -> log warning with remaining count
                -> force shutdown
```

## Implementation details

### Blocking new connections: ShutdownAwareHandshakeInterceptor

Once graceful shutdown starts, the server must not accept new WebSocket connections. I registered a `HandshakeInterceptor` on the STOMP endpoint (`/ws`) so that the server's shutdown state is checked right before every WebSocket handshake. If `isShuttingDown` is true, the handshake is rejected and the client gets a connection error. ZZOL uses SockJS, so the client automatically tries to reconnect. At that point the load balancer just needs to route it to another instance (or a freshly started one).

### Session draining: WebSocketGracefulShutdownHandler

The core implementation, `WebSocketGracefulShutdownHandler`, implements `SmartLifecycle`.

```java
@Override
public void stop(@NonNull Runnable callback) {
    if (isShuttingDown) {
        callback.run();
        return;
    }

    final int currentConnections = getWebSocketSessionCount();

    // No active connections: shut down immediately
    if (currentConnections == 0) {
        isRunning = false;
        callback.run();
        return;
    }

    // Turn on shutdown mode → new connections are blocked from here on
    isShuttingDown = true;
    shutdownFuture.set(new CompletableFuture<>());

    // Check the remaining session count every 5 seconds
    scheduleStatusLogging();

    // Wait with a timeout
    try {
        final CompletableFuture<Void> future = shutdownFuture.get();
        if (future != null) {
            future.get(shutdownWaitDuration.toMillis(), TimeUnit.MILLISECONDS);
        }
    } catch (TimeoutException e) {
        log.warn("Graceful Shutdown 타임아웃: 활성 연결 {} 개가 남아있습니다.",
                getWebSocketSessionCount());
    } finally {
        cleanup();
        callback.run();
    }
}
```

`SmartLifecycle.stop(Runnable callback)` has to call `callback.run()` for Spring to move on to the next shutdown step. If the callback is never called, Spring's whole shutdown process stalls.

I used `CompletableFuture` on purpose. I could have implemented this with polling (Thread.sleep in a loop), but with a CompletableFuture the shutdown can finish **immediately** once all sessions are closed. For example, even if the timeout is 5 minutes, if the game ends after 1 minute and every client leaves, the server shuts down right away instead of wasting 4 minutes. When the status check scheduler, which runs every 5 seconds, sees `remaining == 0`, it calls `future.complete(null)` and releases the wait.

## Configuration values and the domain reasons behind them

### Shutdown timeout: 5 minutes

```yaml
spring:
  lifecycle:
    timeout-per-shutdown-phase: 5m
```

This is how a game in ZZOL goes. Participants who've joined a room play minigames, then spin the roulette based on the results. The minigames implemented so far are a racing game and a card game, and one round of the racing game is about 30 seconds. Rounds don't repeat, and even playing every currently implemented game from start to finish takes less than 5 minutes.

So 5 minutes is **enough time for every game in progress to finish on its own, no matter when the shutdown signal arrives**. Set it too short and games get cut off mid-play; set it too long and deploys are delayed. 5 minutes is an upper bound that covers even the worst case (someone in the middle of playing every game).

### Status check interval: 5 seconds

```java
private static final Duration STATUS_CHECK_INTERVAL = Duration.ofSeconds(5);
```

This is how often the remaining connection count is checked during session draining. It's 5 seconds because ZZOL's WebSocket heartbeat runs every 4 seconds.

```java
config.enableSimpleBroker("/topic/", "/queue/")
        .setHeartbeatValue(new long[]{4000, 4000})
```

If you check more often than the heartbeat interval, you keep running checks that can't yet see sessions dropped by a heartbeat timeout. Setting it a bit longer (5 seconds) than the heartbeat interval (4 seconds) means each check can see session state that has been updated after a full heartbeat cycle.

### Game scheduler awaitTermination: 30 seconds

```java
// RacingGameSchedulerConfig.java
scheduler.setWaitForTasksToCompleteOnShutdown(true);
scheduler.setAwaitTerminationSeconds(30);
```

`setWaitForTasksToCompleteOnShutdown(true)` makes the scheduler call `ExecutorService.shutdown()` on shutdown, which waits until pending tasks complete. With `false`, `shutdownNow()` is called and even running tasks are stopped immediately.

I picked 30 seconds because one round of the racing game is about 30 seconds. During a round, the game scheduler runs tasks that update the game state at fixed intervals. Waiting for the current round to finish needs at least 30 seconds. Since this all runs inside graceful shutdown's 5-minute timeout, a 30-second wait doesn't add much to the total shutdown time.

### Redis Stream thread pool awaitTermination: 10 seconds

```java
// RedisStreamThreadPoolConfig.java
executor.setWaitForTasksToCompleteOnShutdown(true);
executor.setAwaitTerminationSeconds(10);
```

The Redis Stream event listeners handle events like joining a room or starting a game. Each is a single-item operation, and processing an individual event takes tens of milliseconds. 10 seconds is plenty to process every pending event.

It's shorter than the game scheduler's 30 seconds because the work is different in nature. The game scheduler has to wait "until the current round ends," while Redis Stream only needs to consume the queued events in order, so it finishes much faster.

### Delayed removal scheduler awaitTermination: 30 seconds

```java
// DelayRemovalSchedulerConfig.java
scheduler.setWaitForTasksToCompleteOnShutdown(true);
scheduler.setAwaitTerminationSeconds(30);
```

When a player's WebSocket connection drops, the delayed removal scheduler doesn't remove them from the room right away; it schedules a **task that removes them 15 seconds later**. This gives them time to reconnect if it was just a brief network drop.

I picked 30 seconds because the delayed removal wait is 15 seconds. When graceful shutdown starts, some delayed removal tasks may already be scheduled. A task that runs up to 15 seconds later, plus its execution time, fits comfortably in 30 seconds.

## The full shutdown sequence

Here is the whole sequence, from the OS to process exit.

```
[OS]  docker stop / kill / CodeDeploy stop
  |
  v
[OS]  SIGTERM (signal 15) --> JVM process
  |
  v
[JVM] Shutdown Hook triggered
  |
  v
[Spring] ApplicationContext.close()
  |
  v
[Spring] SmartLifecycle.stop() -- phase MAX_VALUE first
  |
  +--[WebSocket] GracefulShutdownHandler.stop()
  |    |
  |    +-- shuttingDown = true
  |    |   (HandshakeInterceptor rejects new connections)
  |    |
  |    +-- Wait for active sessions to drain
  |    |   (check every 5s, timeout 5min)
  |    |
  |    +-- All sessions closed OR timeout reached
  |         |
  |         v
  |       callback.run() --> Spring continues
  |
  v
[Spring] Tomcat connector paused
  |       (stop accepting new HTTP requests)
  |       (wait for in-flight requests)
  |
  v
[Spring] Bean destruction phase
  |
  +-- Game scheduler shutdown (await 30s)
  |     -> wait for current racing round to finish
  |
  +-- Delay removal scheduler shutdown (await 30s)
  |     -> wait for pending player removals
  |
  +-- Redis Stream thread pool shutdown (await 10s)
  |     -> drain queued events
  |
  +-- DataSource.close()
  +-- RedisConnectionFactory.close()
  |
  v
[JVM] All shutdown hooks completed
  |
  v
[OS] Process exits (exit code 0)
```

SIGTERM → JVM shutdown hook → Spring ApplicationContext.close() → SmartLifecycle (in phase order) → bean destruction → process exit. In this chain, WebSocket session draining starts at the very front (phase MAX_VALUE), and infrastructure cleanup (Redis, DB) happens at the very end.

## Key points

- **WebSocket is not covered by Spring's `server.shutdown: graceful`.** That setting only handles Tomcat's HTTP requests. WebSocket session draining has to be handled yourself by implementing SmartLifecycle.
- **Setting the SmartLifecycle phase to MAX_VALUE makes its stop() get called first.** WebSocket session cleanup has to start before Redis and the DB shut down so that the cleanup can still access data.
- **Blocking new connections during shutdown is done in a HandshakeInterceptor.** Check the `isShuttingDown` flag and reject the handshake with `return false`. Without this, shutdown can be delayed indefinitely.
- **Set the timeout based on the longest game in the domain.** Every game in ZZOL finishes within 5 minutes, so the shutdown timeout is 5 minutes too. An arbitrary timeout either cuts games off if it's too short or delays deploys if it's too long.
- **Understand the difference between SIGTERM and SIGKILL.** SIGTERM is a shutdown request the process can handle; SIGKILL is not. Graceful shutdown only works with SIGTERM. Use `kill -9` and none of it matters.
