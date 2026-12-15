---
title: Designing a game server that doesn't lose messages on an unstable network
date: 2026-02-14 09:44:21
updated: 2026-03-02 16:31:45
publish: true
tags:
  - ZZOL
  - QA
  - message-recovery
series: ZZOL Dev Log
---
While building a real-time multiplayer game, we ran into a problem: in certain situations, a user would fall out of the game flow. In this post I'll go through how we analyzed the problem and fixed it.
## Recognizing the problem
### User feedback
ZZOL is a game service where several people play together in real time. We had been collecting feedback from people since launch, and some of the complaints were ones we didn't expect.

> "I checked KakaoTalk in the middle of a game and came back, and I'm the only one on a different screen"

> "My friends are spinning the roulette and I'm still on the results screen"

At first I thought it was just a simple bug. But as the same feedback kept coming in, I realized there was a pattern.
### Looking at the monitoring data
To understand the problem, I went through our monitoring logs. When I traced the moments where users dropped out, they had something in common: most of them happened **right after a screen transition**. Digging further, I found logs showing the WebSocket connection dropping and reconnecting just before the user fell out. The connection dropped for a variety of reasons.

- Switching between apps (going from Chrome to KakaoTalk and back)
- Short mobile network drops (WiFi ↔ LTE switches, a briefly weak signal)
- The browser going to the background (using another app on mobile and coming back)

The problem happened when one of these overlapped with the timing of a screen transition. Because this is a game, if even one person falls out of the flow, the whole game gets awkward, so this was a pretty serious problem.

### Understanding the domain

To understand the problem properly, you first need to know how a ZZOL game flows.

In ZZOL, several people gather in a room and play a mini-game, and then a roulette is spun based on the results to pick who pays. Simplified, the flow looks like this.

```
Enter room → Lobby → Mini-game → Results → Roulette → Who pays
```

There is one key constraint here: **every player always has to be looking at the same screen.** When the host presses the "next step" button, every player's screen has to switch at the same time. If even one person is on a different screen, the game doesn't work.

We implemented this synchronization with WebSocket. When the host presses the button, the server broadcasts a screen transition message to every client, and each client moves to that screen when it receives the message.

### How the problem happens

But WebSocket only delivers messages **to clients that are connected**. A disconnected client doesn't receive the message, and messages that have already gone out don't come back after it reconnects.

Here is a concrete scenario. Player 1 (the host) and Player 2 are on the results screen. Player 2 switches apps to check a KakaoTalk notification. The mobile browser goes to the background and its WebSocket connection drops. Meanwhile, the host presses the roulette button. The server broadcasts the screen transition message, and Player 1 moves to the roulette screen. Player 2 was disconnected, though, so they never get that message.

Player 2 comes back to the browser and the WebSocket reconnects. But the server has already sent the message, so it doesn't send it again. Player 2 is left alone on the results screen and can't follow the rest of the game.

It isn't only that the screen is different; the game progress itself gets out of step. Player 2 doesn't see the roulette result and can't follow the next steps either. Refreshing doesn't help, because the page still doesn't sync with the game state that has already moved on. In the end they have to leave the room and come back in, or start the game over from the beginning.

## Looking for a solution

### Considering RabbitMQ

The first option I considered was bringing in a message broker like RabbitMQ. With a Durable Queue, messages can pile up while a client isn't connected and be delivered automatically when it reconnects.

After looking into it, though, it didn't fit our situation.

First, it didn't fit the existing architecture. We were already using Redis for several things, including session management, caching, and distributed locks. Adding new infrastructure just for message recovery would mean more things to manage. It would also have required rewriting the whole current WebSocket message flow.

Second, the nature of our games meant we'd have a "message flood" problem. Take the racing game: player positions are updated in real time, so dozens of messages go back and forth every second. If a client is disconnected for 3 seconds and then reconnects, hundreds of position update messages that piled up in the meantime arrive all at once. The client stutters while it works through that old data in order, and old position data is meaningless anyway.

RabbitMQ is optimized for "preventing message loss." Its goal is to deliver every message, in order, without missing any. A real-time game is different: the current state matters more than past data. What we needed was "syncing the current state" rather than "redelivering every message."

Third, the lifetime of a game was short. A room is created, and when the game ends it is deleted. It lasts an hour at most. Creating a queue for every room and cleaning it up afterwards adds overhead, and it was too heavy a solution for something that lives that briefly.

### Building it ourselves on Redis Stream

In the end we decided to build it ourselves using Redis Stream, which we were already using.

The core idea is simple. Important messages are stored in a Redis Stream, and the client remembers the ID of the last message it received. When it reconnects, it asks the server, "if there are any messages after this ID that I missed, give them to me."

There are two differences from RabbitMQ. We store messages **selectively** instead of storing all of them. And instead of the server pushing everything out automatically, **the client asks when it needs to**.

## Implementation

### Overall architecture

**Normal state (sending messages)**

```
[ Server ]
    |
    +-- WebSocket message ----+--------------+
    |                         |              |
    v                         v              v
[ Redis Stream ]        [ Client A ]   [ Client B ]
(save message +         (received)     (received)
 generate streamId)          |              |
                             v              v
                        localStorage    localStorage
                        save streamId   save streamId
```

**Recovery state (on reconnect)**

```
[ Client B ] -- reconnect detected
    |
    v
get lastStreamId from localStorage
    |
    v
call Recovery API --------------------------> [ Server ]
"give me messages after lastStreamId"              |
                                                   v
                                             [ Redis Stream ]
                                              XRANGE query
                                                   |
    <-------- return missed messages --------------+
    |
    v
process by message type
    |
    +-- screen transition --> process only last one --> navigate
    |
    +-- state sync ---------> dispatch to subscribers
```

### Backend

On the backend I implemented three things.

First, the logic for storing messages. When a WebSocket message is sent, it is also stored in a Redis Stream. Not every message is stored, only the ones that need to be recoverable. That means only messages that must not be missed, like screen transitions or game results. High-frequency messages like racing game position updates are not stored.

Second, passing the streamId along. When a message is stored in a Redis Stream, a unique ID is generated. We send this ID down to the client along with the message. The client keeps it and uses it when it reconnects.

Third, the Recovery API. When a client asks for "the messages I missed after this ID," it looks up the messages after that ID in the Redis Stream and returns them.

### Frontend

On the frontend I implemented four things.

First, saving the streamId. Every time a WebSocket message comes in, its streamId is saved to localStorage. The key is a combination of `joinCode` and `playerName`. We sometimes test by opening several tabs in the same browser as different players, and in that case the streamIds must not get mixed up.

Second, detecting reconnects. The client detects when the WebSocket connection drops and comes back. At that point it calls the Recovery API with the streamId it saved.

Third, handling the recovered messages. The client processes the messages it got back from the Recovery API. There is an important design decision here: for screen transition messages, it processes **only the last one**. Several screen transitions may have happened while the client was disconnected, say from the results screen to the roulette, and from the roulette to the screen showing who pays. There's no need to go through every step in between; the client can go straight to the final state, the who-pays screen.

Fourth, routing to subscribers. State sync messages that aren't screen transitions are delivered to the subscribers for that screen. For example, card game state messages are routed so that the card game screen component handles them.

### Recovered message processing flow

```
+---------------------------------------------------------------+
|                  Recovery Message Processing                   |
+---------------------------------------------------------------+
|                                                               |
|   Recovery API response (3 messages)                          |
|      |                                                        |
|      |   +-----------------+                                  |
|      +-->| SHOW_ROULETTE   |-- screen transition ---- save    |
|      |   +-----------------+                           |      |
|      |                                                 v      |
|      |   +-----------------+                    lastScreenMsg |
|      +-->| GAME_STATE      |-- state sync -- dispatch to subs |
|      |   +-----------------+                                  |
|      |                                                 |      |
|      |   +-----------------+                           v      |
|      +-->| SHOW_WINNER     |-- screen transition ---- save    |
|          +-----------------+                           |      |
|                                                        v      |
|                                                 lastScreenMsg |
|                                                        |      |
|   ----------------------------------------------------------  |
|   after loop                                                  |
|      |                                                        |
|      v                                                        |
|   process lastScreenMsg (SHOW_WINNER)                         |
|      |                                                        |
|      v                                                        |
|   navigate('/winner') --> jump to final screen                |
|                                                               |
|   * SHOW_ROULETTE is ignored (intermediate step)              |
|                                                               |
+---------------------------------------------------------------+
```

## Recovery strategy

Treating every message the same way is wasteful. We decided whether to store a message based on what kind of message it is.

```
+---------------------------------------------------------------+
|                    Message Storage Strategy                    |
+---------------------------------------------------------------+
|                                                               |
|   Message Type            Characteristics      Storage        |
|   ----------------------------------------------------------  |
|                                                               |
|   Screen Transition       - frequency: low     O Save         |
|   (SHOW_ROULETTE,         - importance: high   (Redis Stream) |
|    SHOW_WINNER)           - critical if missed                |
|                                                               |
|   ----------------------------------------------------------  |
|                                                               |
|   Game Progress           - frequency: high    X Don't Save   |
|   (racing position,       - importance: low                   |
|    realtime updates)      - only latest needed                |
|                                                               |
+---------------------------------------------------------------+
```

### Screen transition messages → stored

Screen transition messages are stored in a Redis Stream and recovered on reconnect.

These messages are infrequent, around 3 to 5 per game. But missing one is critical: once you miss one, you can't follow the rest of the game at all. So they always have to be recovered.

### Game progress state → not stored

Messages like racing game position updates are not stored.

These messages are frequent. Positions are updated every frame. If we stored all of them and replayed them, we'd get the "message flood" problem I described earlier. On top of that, replaying past positions in order is pointless. All you need is the current position.

For now I haven't implemented recovery for these messages. In a real-time game, when a client drops for a moment and comes back, it naturally starts receiving from the next update, so I judged that this wasn't a critical problem.

## Wrapping up

The approach comes down to three things.

First, selective storage. We store only the messages that need to be recoverable instead of all of them. Only messages that are critical to miss, like screen transitions, are stored.

Second, client-driven recovery. The server doesn't push everything out automatically; the client asks when it needs to.

Third, jumping to the last state. For screen transition messages, the client goes straight to the final state without stepping through everything in between.

It might seem like bringing in a message broker like RabbitMQ would solve this automatically, but given the nature of our domain, it could actually cause problems. When the goal is "syncing the current state" and not "preventing the loss of every message," building only as much as we needed ourselves was the better fit.
