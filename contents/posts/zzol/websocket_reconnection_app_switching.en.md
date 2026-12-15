---
title: Keeping the WebSocket experience smooth when a mobile app goes to the background
date: 2025-08-13 09:44:21
updated: 2026-03-02 16:24:57
publish: true
tags:
  - Woowa Tech Course
  - ZZOL
  - websocket
series: ZZOL Dev Log
---
## The problem
While we were quickly building the MVP and testing it, I found that **if you used another app and then came back, WebSocket communication no longer worked**.

When I looked into it, how long a WebSocket stays alive in the background after an app switch differs by device and environment, on mobile and PC alike. From my tests, on an iPhone or a MacBook the connection seems to get cut within 4 to 5 seconds in most cases.

On top of that, the client code had no logic for detecting the background, so when the OS closed the WebSocket, the client didn't even notice.

On the server side, once the connection drops like this and the subscriptions are removed, the subscription info stored in the `SubscriptionRegistry` of `SimpleBrokerMessageHandler` is removed automatically, so the server can no longer send messages to the client.

Another problem was that when the client tried to reconnect, it used a new session id instead of the one it had before. So even though the server saw a different session id, it had to be able to tell that this was an existing user.

## Requirements
Users should be able to keep using the service reliably even when they switch apps.
### Detailed requirements
- The client has to detect when the service goes from background to foreground and request a new connection.
- When a client shows up with a different session id, the server has to link it back to the existing player.

## Groundwork
### How should we manage users and players?
Our service currently has no unique identifier for telling players apart. We aren't using a DB, and there was no case where players needed to be distinguished from each other, so we never added an id.

Instead, we used the room's joinCode and the player's playerName like a composite key, in the form `joinCode:playerName`. We also had to keep track of the `sessionId` used for the WebSocket connection, so that when a reconnect request came in we could tell whether that user was an existing player.

```java
// Player session mappings  
private final ConcurrentHashMap<String, String> playerSessionMap; // "joinCode:playerName" -> sessionId  
private final ConcurrentHashMap<String, String> sessionPlayerMap; // sessionId -> "joinCode:playerName"
```

### What happens when a Disconnect is detected?
The very first thing the server needed to do was remove the player from the room when a Disconnect was detected. Even if that user disconnected, the other users in the room had to be able to keep using the service, so detecting and removing disconnected players was a must.

When the WebSocket connection drops, a Disconnect message comes from the client, and the server can receive it. For how messages like this are received, see [[how_spring_handles_websocket]]!

**I spent a lot of time on the question "when the server detects a Disconnect, at which stage should it remove the player from the room?"** Along the way I dug into the internals of Spring's WebSocket implementation and ran a lot of experiments, and here is what I have worked out so far about disconnection!
```
Client sends DISCONNECT frame
	↓ 
PreSend interceptor runs (before the DISCONNECT message is handled)
	↓ 
Message broker handles the DISCONNECT frame (no routing, prepares to close the connection)
	↓ 
PostSend interceptor runs (after the DISCONNECT message is handled)
	↓ 
TCP WebSocket connection closes
	↓ 
SubProtocolWebSocketHandler.afterConnectionClosed() ← WebSocket level
	↓ 
clearSession() is called
	↓ 
StompSubProtocolHandler.afterSessionEnded() ← STOMP protocol level
	↓ 
SessionDisconnectEvent is published 
```
Out of these, I first implemented player removal in postSend. But that wasn't using the interceptor for what it is meant for, and it runs earlier than the point where Spring decides the TCP socket has closed, so I thought it might break consistency. Also, not long ago I found a problem where, if the browser was force-closed, the client never got to send a Disconnect frame, the TCP connection just dropped, and the player was never removed from the room.

So I looked further. Once the TCP socket is fully closed, Spring detects the STOMP disconnection internally and publishes a SessionDisconnectEvent automatically. I decided it was a better point to handle this, so I catch that event and remove the player from the room there.

## First try: what if we only add reconnection in the client code?
On the server, as described above, we removed the player from the room as soon as a Disconnect was detected.

In the client code, I used the Page Visibility API to detect when the service came back from the background to the foreground, and made the client request a new WebSocket connection to the server at that moment.

On the server, we looked at the joinCode and playerName in the headers of the connection request message, found the right room, and created and added the player object again.

### Something feels off.
It did work. What felt a bit off, though, was the player disappearing from the room the moment the user switched apps.

Looking at other games of a similar kind, whether it was PUBG, Overwatch, or TenTen, none of them kicked a user out immediately on an app switch. They gave a short grace period and only removed the user if they still didn't come back.

We wanted to borrow that for our service too.
## Second try: a 15-second grace period
When a user's Disconnect is detected, we now give a short grace period. I had in mind cases like leaving to share the joinCode in another app or checking an urgent notification. So we gave 15 seconds, and if the user didn't come back to the service within that time, we removed the player from the room.

I used ScheduledFuture to implement this.
```java
public void schedulePlayerRemoval(String playerKey, String sessionId, String reason) {  
    log.info("플레이어 지연 삭제 스케줄링: playerKey={}, sessionId={}, delay={}초",  
            playerKey, sessionId, REMOVAL_DELAY.getSeconds());  
  
    // Set the disconnected player's ready state to false  
    playerDisconnectionService.cancelReady(playerKey);  
  
    // Register a new schedule  
    final ScheduledFuture<?> future = taskScheduler.schedule(  
            () -> {  
                executePlayerRemoval(playerKey, sessionId, reason);  
                stompSessionManager.removeSession(sessionId);  
            },  
            Instant.now().plus(REMOVAL_DELAY)  
    );  
  
    scheduledTasks.put(playerKey, future);  
}
```

So even if a user switches apps for a moment, the player stays in the room. In exchange, I made it so the host can't start the game while someone is briefly away like that.

## TODO
A WebSocket connection also drops when the network connection type changes, and a new session id is issued. Unlike switching apps, some of these situations are out of the user's control, so I think this issue should be dealt with first.

While solving that, I expect to work through questions like how to propagate the game time again when the connection drops mid-game, and how to redeliver the messages that were missed while disconnected.
