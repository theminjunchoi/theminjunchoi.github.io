---
title: "For five minutes during a deploy, there are two servers: building settlement that never adds points twice"
date: 2026-07-30 23:30:00
updated: 2026-10-03 21:38:21
publish: true
tags:
  - ZZOL
  - redis
  - redis-stream
  - consumer-group
series: ZZOL Dev Log
---

While designing the season ranking feature, I found that with the current structure a user's points could be added twice. Luckily I found it before deploying instead of finding it through an outage. This post covers why the problem happens, which alternatives I compared, and why I chose Consumer Groups.

## The problem

Season ranking adds points based on the place you get in a mini-game. First place gets 100 points, second place gets 70, and points accumulate over a month to determine tiers and rankings. The unit of settlement is a single game, not a room. If a room plays three games, settlement happens three times.

ZZOL uses Redis Stream to pass events between servers, and every consumer is a broadcast consumer: every server receives every event and handles it on its own. There's a reason for this. A WebSocket connection is attached to one server, and whoever publishes an event doesn't know which server the recipients are connected to. So every server receives the event and forwards it only to its own connected users. For a server with no relevant users, the message just passes by.

```mermaid
flowchart LR
    E[Game start event] --> S[Redis Stream]
    S --> A[Server 1]
    S --> B[Server 2]
    A --> UA[Forward to users in the room]
    B --> X[No connected users,<br/>nothing happens]
```

Two servers receiving the same message is fine because a notification has no side effects when it's received. Season points are different. Points are a single global value in the DB. If two servers receive the event "MJ placed 2nd, 70 points", each adds 70 to the DB in its own transaction, and the result is 140 points.

But is there ever really a moment with two servers? ZZOL uses blue/green deployment. The new version is started alongside the old one and traffic is moved over all at once, so the switch itself is instant. The old version isn't killed right away, though. So that a deploy doesn't cut off a game in progress, the old server gets a grace period of up to 5 minutes (the value decided in [[graceful_shutdown]]). During those 5 minutes, new connections go to the new server, while the old server finishes the games it was running and, when a game ends, publishes the settlement event. Every deploy creates a window of up to 5 minutes where two servers consume the same stream.

```mermaid
sequenceDiagram
    participant Old as Old server (blue)
    participant S as Redis Stream
    participant New as New server (green)
    participant DB as MySQL

    Note over Old: Game in progress ends
    Old->>S: Publish "MJ 2nd, +70P" event
    S->>Old: Broadcast delivery
    S->>New: Broadcast delivery
    Old->>DB: Points +70 (70P)
    New->>DB: Points +70 (140P)
    Note over DB: Same game, settled twice
```

To put the problem together:

- For up to 5 minutes after a deploy, two servers consume the same stream.
- A settlement event must be applied to the DB exactly once, however many servers there are.
- Nothing can be lost either. If a settlement event disappears, the points the user earned disappear with it.
- The existing notification events must keep their broadcast behavior.

## Cause

Double settlement happens because broadcast consumption assumes that every server that receives a message processes it.

When a listener receives a message, it doesn't check whether the message is one it should handle. That assumption holds for side-effect-free messages like notifications, but for messages that update global state, it produces as many duplicate updates as there are servers. A settlement event contains everything: who placed where and how many points they get. Even a server that doesn't hold the room's state has no trouble adding the points to the DB.

So for settlement events at least, either the delivery itself has to go to only one server, or, if several servers receive it, the result has to be applied only once.

## Solutions

### 1. Keep broadcast + a DB unique constraint

Put a unique constraint on (game session, game type, user) in the settlement ledger table and let the DB reject the second settlement attempt.

This does keep the data consistent, but it has two problems.

First, N-1 of the N servers do pointless work every time, receiving the event and then throwing it away. Even in normal operation, every server receives every settlement event, tries to process it, and bounces off the constraint.

Second, settlement isn't a single INSERT. It's a chain of writing the ledger, adding points, calculating the tier, and updating the ranking, so a single constraint can't guard the whole thing.

### 2. Keep broadcast + a distributed lock + a completion marker

ZZOL already has a distributed lock and a "processed" marker, built in [[distributed_lock_and_race_condition]]. Those could be applied to settlement as well.

There's an easy point to get confused about here. A lock only puts the two servers in order so they don't run at the same time. It doesn't reduce how many times the work runs. If blue adds 70 first and releases the lock, green takes the lock 3 seconds later and adds 70 again. The ordering was perfect and the result is 140 points. So a lock alone isn't enough, and it has to come with a completion marker that says "already processed".

With both the lock and the marker, duplicates are mostly prevented. But the structure still delivers many times and lets only one through, so there's constant lock contention. The bigger problem is that the marker goes to Redis and the settlement goes to MySQL. Those are two writes to two different stores, and they can't be wrapped in a single transaction. If a server dies after writing only the marker, a redelivery gets skipped and the points are lost. If it dies after writing only the settlement, a redelivery adds them again and creates a duplicate. Depending on when the server dies, you end up with either a loss or a duplicate.

### 3. Bring in an external broker

With RabbitMQ or Kafka, work-queue consumption comes out of the box. But I already reached the same conclusion in [[message_recovery]]: adding infrastructure for a single feature was too much then and is still too much now.

### 4. Redis Stream Consumer Group (the option I chose)

Redis Stream already has a consumption model that is the opposite of broadcast: the Consumer Group. It's a work-queue model that hands each message to only one consumer in the group. It works more like parcel delivery than a broadcast.

```mermaid
flowchart LR
    E[Settlement event] --> S[Redis Stream]
    S -->|Consumer Group| C[Only one of<br/>the two servers receives it]
    C --> DB[(+70 in DB, once)]
```

Consumer Groups were actually something I looked at before and decided not to use. There were three reasons at the time: with a single instance there was nobody to split the reads with, [[outbox_pattern]] was enough to guarantee publishing, and since the stream kept only the latest 100 entries, a redelivery mechanism would have had no messages left to recover.

For this problem, none of those three reasons hold. The 5-minute blue/green window is a multi-instance situation by definition. Unlike notifications, points need guaranteed consumption. And the retention count can be set differently for each stream.

## Why I chose it

I chose this approach because it removes the root cause at the delivery layer.

Options 1 and 2 deliver N times and then filter out N-1 of them. If the root cause is "delivered many times", the right fix is to deliver once. A Consumer Group has Redis do that distribution for you. Picking who processes a message, having another server take over when the processing server dies, and remembering which messages are still incomplete are all built into Redis. If I built it myself, I would have to solve all of that distribution problem in application code.

This structure has the following advantages.

- Duplicate delivery goes away in normal operation. No wasted work on N-1 servers and no lock contention.
- If the processing server dies, the message stays in the pending entries list (PEL) and another server reclaims it. This also takes care of the no-loss requirement.
- No new infrastructure. Only the consumption model changes, on top of the Redis Stream I already use.
- The existing notification streams are untouched. Only the settlement stream is consumed as a work queue.

Consumer Groups don't eliminate duplicates completely, though. If a server dies right before sending the acknowledgement (ACK), the same message is delivered again. So the final structure has two layers of defense. The Consumer Group removes duplicate delivery in normal operation, and the unique constraint on the settlement ledger makes redeliveries after a failure harmless. Option 1 wasn't dropped. It became the last line of defense.

## How the code changed

### Code changes

I made the settlement event ID derived from the game instead of a random UUID. Even if blue and green each publish the same game ending, they need to produce the same ID so it's possible to tell that it's the same settlement.

```java
// same game, same ID, no matter which server creates it or when
String eventId = "settlement:" + roomSessionId + ":" + miniGameType;
```

On the consuming side, the ACK depends on how processing went. The completion ACK is sent only on success, and on failure the message stays in the PEL so it still has a chance to be retried.

```java
try {
    processor.process(record);
    acknowledge(record);        // ACK only on success
} catch (PoisonMessageException e) {
    deadLetterPublisher.publish(record, e.getMessage());
    acknowledge(record);        // isolate messages that will always fail and finish
} catch (Exception e) {
    // no ACK; it stays in the PEL and becomes a reclaim target
}
```

### Structural changes

```mermaid
flowchart TD
    G[Game ends] --> T["Result save transaction<br/>+ settlement event record (Outbox)"]
    T --> S["Settlement stream settlement:result<br/>(retains 10,000 entries)"]
    S -->|Consumer Group: only one server receives| C[Settlement processing]
    C --> DB[("Ledger unique constraint blocks duplicates<br/>leaderboard also reads this table")]
    C --> N[Ranking change notification]
    N -->|Back to the existing broadcast stream| W[Every server sends to<br/>its own connected users]
```

- Publishing goes through the existing Outbox path. Saving the result and recording the event happen in one transaction.
- A reclaim scheduler checks the PEL every 30 seconds, takes ownership of messages left unhandled for more than 60 seconds, and reprocesses them. Messages picked up by an old server that went away during a deploy are the typical case.
- A message that fails five times is isolated into a DB table for a person to look at. If a malformed message were left alone, the reclaim scheduler would keep bringing it back in an infinite loop.
- Only the settlement stream retains 10,000 entries. If an unprocessed message gets trimmed, its PEL entry may still be there but the reclaimed body is empty, so a stream whose purpose is guaranteed processing needs a different retention count to begin with.
- For observability, XPENDING, which I couldn't use in [[zzol_metric_improvement]], is now a real metric. The number delivered but not completed (pending), the number not even delivered yet (lag), and the number isolated are exposed as gauges.

The end of the flow is the interesting part. After settlement finishes, the ranking change notification goes back onto a broadcast stream. Broadcast and work queue live side by side in one codebase, and each event rides the consumption model that fits it.

## Questions about the design

### Can't the listener just check whether the room is mine and handle only those?

> Even during a deploy, the old server handles the old rooms and the new server handles the new rooms. Can't each server just pick out its own rooms' events?

It's true that rooms don't get mixed. But two things get in the way.

First, there's no way to tell what "my room" is. It seems like you could go by whether the room is in my memory, but room creation events are broadcast too, so a copy of each room created after the switch also exists in the old server's memory. Having a copy of a room and owning it are two separate things.

Second, coming up with an ownership rule means solving the distribution problem ("who processes this message?") yourself in application code. Who takes over when the owner dies, and how do you close the gap where nobody thinks a message is theirs and it gets lost? All of that comes along with it. The Consumer Group is Redis's existing answer to that distribution problem.

### If you use a Consumer Group, why do you still need the unique constraint?

> You said only one server receives it. Isn't two layers of defense overkill?

A Consumer Group's delivery guarantee is at-least-once. Every message is delivered at least once, but exactly-once isn't guaranteed. If a server commits the settlement to the DB and dies just before sending the ACK, Redis sees the message as incomplete and delivers it again.

So the two have separate jobs. The Consumer Group reduces how often duplicates are delivered, and the unique constraint makes the duplicates that still slip through harmless. Neither replaces the other. When I looked at Consumer Groups before, I wrote down that "even with groups, idempotency is still needed separately", and that sentence became the backbone of this design.

## Verification

After implementing it, I verified the following.

- Integration tests run end to end through publishing, Consumer Group consumption, idempotent settlement, and ACK, against real Redis and MySQL. They also check that the PEL is empty after processing, to confirm the ACK actually went through.
- Unit tests pin down each case: the three ACK branches (success, isolating permanent failures, holding temporary failures), ownership transfer in the reclaim scheduler, isolation after five failures, skipping redelivered events, and reprocessing across a season boundary.
- I ran the full server and frontend locally and actually played games, and watched settlement events get consumed by the group and show up in the ledger and the rankings.

There was one thing the tests didn't catch. The self-recovery logic for when the group disappears (NOGROUP) was actually dead. When Spring wraps a Lettuce exception, the top-level message doesn't contain the word NOGROUP, so the recovery condition never matched. Instead of recovering, it logged an error on every poll, and I only found it after the integration test output file had grown to 177MB. The bug had been hidden because the test setup created the group directly. I fixed it to check the entire cause chain of the exception.

## Trade-offs

- There are new things to watch in operation: PEL management, the reclaim scheduler, and the isolation table. These are exactly what I once put off as "too much management overhead", but for this feature they are the part that guarantees processing.
- Because delivery is at-least-once, idempotent processing is still needed separately. A Consumer Group doesn't give you idempotency.
- Consumer registrations from servers that went away in a blue/green swap stay in the group. Reclaiming still works, so functionality isn't affected, but it adds noise to the metrics. Cleaning that up is left as follow-up work.
- There's one consumer per server, so if two results for the same member are delivered to different servers, they can be processed out of order. Settlement is currently additive, so order doesn't matter, but if something order-sensitive like a win streak is added, per-member routing needs another look.

## Results

What this change really does is split consumption models by the nature of each event, on top of the same stream infrastructure. Applying a Consumer Group was the means to that.

Before, every event was consumed through a single broadcast model, and that was fine as long as its assumption held. The assumption broke the first time an event that updates global state showed up, and after comparing the alternatives, the answer was a Consumer Group.

With this structure, I got the following.

- Even during the 5 minutes when two servers overlap during a deploy, points are settled once.
- If the processing server dies, the message isn't lost and another server takes it over.
- Notifications go out as broadcasts and settlements go through a work queue, so each event uses the consumption model that fits it.
- The number of pending and isolated messages is observed through metrics that Redis reports directly, instead of approximations.

Broadcast is still the default consumption model for ZZOL's real-time notifications, and only the settlement stream is consumed as a work queue. Neither is the better technology in general. Different kinds of events just call for different ways of consuming them.

Now, even if a deploy goes out in the middle of a game, I don't have to worry about points.
