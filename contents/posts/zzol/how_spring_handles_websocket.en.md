---
title: How Spring WebSocket works under the hood
date: 2025-08-12 09:44:21
updated: 2026-03-02 16:24:16
publish: true
tags:
  - spring
  - ZZOL
  - websocket
series: ZZOL Dev Log
---
This will make more sense if you read [[how_spring_injects_httpsession]] first!

How does Spring set up a WebSocket connection? Let's trace the process.

## How Spring upgrades a connection to WebSocket
```
HTTP Request (GET /ws) 
	↓ 
DispatcherServlet.doService() 
	↓ 
DispatcherServlet.doDispatch() 
	↓ 
HandlerMapping.getHandler() (WebSocketHandlerMapping is used here) 
	↓ 
HandlerAdapter.handle() (HttpRequestHandlerAdapter is used here) 
	↓ 
WebSocketHttpRequestHandler.handleRequest() 
	↓ 
DefaultHandshakeHandler.doHandshake()
	↓ 
RequestUpgradeStrategy.upgrade() (the HTTP connection is upgraded to a WebSocket connection)
	↓
DispatcherServlet drops out completely
	↓ 
From here on, the WebSocket handler processes every message directly
```

### What happens after a successful handshake?
- The physical TCP connection stays the same
- Messages don't go through DispatcherServlet
- Tomcat/Jetty routes them straight to the WebSocket handler
- Spring's WebSocket infrastructure handles them directly
### Comparing the flows
#### HTTP request
```
TCP → Tomcat → DispatcherServlet → Controller → Response 
```
#### WebSocket message (after a successful handshake)
```
TCP → Tomcat WebSocket Container → SubProtocolWebSocketHandler → ChannelInterceptor → @MessageMapping
```

## From client to server
```
WebSocket Frame (STOMP CONNECT)
    ↓
SubProtocolWebSocketHandler.handleMessage() (called by the servlet container)
    ↓  
StompSubProtocolHandler.handleMessageFromClient()
    ↓
Spring Message sent to clientInboundChannel
    ↓
ChannelInterceptor (custom interceptors run here!)
    ↓
SimpleBroker or an external broker
    ↓
@MessageMapping controller (presend before, postsend after)
```

### SubProtocolWebSocketHandler.handleMessage() is called
```java

@Override  
public void handleMessage(WebSocketSession session, WebSocketMessage<?> message) throws Exception {  

	// Get the session
    WebSocketSessionHolder holder = this.sessions.get(session.getId());  
    if (holder != null) {  
       session = holder.getSession();  
    }  
    
    // Find the protocol handler (STOMP, etc, ...)
    SubProtocolHandler protocolHandler = findProtocolHandler(session);  

	// Delegate
    protocolHandler.handleMessageFromClient(session, message, this.clientInboundChannel);  
    if (holder != null) {  
       holder.setHasHandledMessages();  
    }  
}
```
### StompSubProtocolHandler.handleMessageFromClient() is called

```java
@Override  
public void handleMessageFromClient(WebSocketSession session,  
       WebSocketMessage<?> webSocketMessage, MessageChannel targetChannel) {  
  
    /* Omitted above
    1. Convert the WebSocket message -> ByteBuffer
    2. Decode STOMP frames
    3. Preserve ordering (one message can arrive split across several frames)
    */

	// 4. Handle each STOMP message
    for (Message<byte[]> message : messages) {  
       StompHeaderAccessor headerAccessor =  
             MessageHeaderAccessor.getAccessor(message, StompHeaderAccessor.class);  

       StompCommand command = headerAccessor.getCommand();  
       boolean isConnect = StompCommand.CONNECT.equals(command) || StompCommand.STOMP.equals(command);  
  
       boolean sent = false;  
       try {  
		  // 5. Put session info in the Spring Message headers
          headerAccessor.setSessionId(session.getId());  
          headerAccessor.setSessionAttributes(session.getAttributes());  
          headerAccessor.setUser(getUser(session));  
          if (isConnect) {  
             headerAccessor.setUserChangeCallback(user -> {  
                if (user != null && user != session.getPrincipal()) {  
                   this.stompAuthentications.put(session.getId(), user);  
                }  
             });  
          }  
          headerAccessor.setHeader(SimpMessageHeaderAccessor.HEART_BEAT_HEADER, headerAccessor.getHeartbeat());  
          
          try {  
            // Sent to clientInboudChannel here! 
            // → channelToUse.send()
            // → AbstractMessageChannel.send() 
            // → ChannelInterceptorChain.applyPreSend() 
            // → ChannelInterceptor.preSend() is called! (Custom)
            // → Actual message handling (@MessageMapping)
            // → Subscription info saved in SimpleBrokerMessageHandler's SubscriptionRegistry
            // → ChannelInterceptorChain.applyPostSend()
            // → ChannelIntercaptor.postSend() is called (Custom)
	         SimpAttributesContextHolder.setAttributesFromMessage(message); 
             sent = channelToUse.send(message);  
  
             if (sent) {  
                if (this.eventPublisher != null) {  
                   Principal user = getUser(session);  
                   if (isConnect) {  
                      publishEvent(this.eventPublisher, new SessionConnectEvent(this, message, user));  
                   }  
                   else if (StompCommand.SUBSCRIBE.equals(command)) {  
                      publishEvent(this.eventPublisher, new SessionSubscribeEvent(this, message, user));  
                   }  
                   else if (StompCommand.UNSUBSCRIBE.equals(command)) {  
                      publishEvent(this.eventPublisher, new SessionUnsubscribeEvent(this, message, user));  
                   }  
                }  
             }  
          }  
          finally {  
             SimpAttributesContextHolder.resetAttributes();  
          }  
       }  
}
```

## From server to client!
```
SimpMessagingTemplate.send() in a @Controller
    ↓
Message sent to clientOutboundChannel
	↓
SimpleBroker or an external broker
    ↓
SubProtocolWebSocketHandler.handleMessage()
    ↓
StompSubProtocolHandler.handleMessageToClient()
    ↓
Converted to a WebSocket frame and sent to the client (by Tomcat/Jetty)
```
### SimpMessagingTemplate.send() in a @Controller
```java
@MessageMapping("/room/{joinCode}/update-players")  
public void broadcastPlayers(@DestinationVariable String joinCode) {  
    final List<PlayerResponse> responses = roomService.getAllPlayers(joinCode)  
            .stream()  
            .map(PlayerResponse::from)  
            .toList();  
  
    messagingTemplate.convertAndSend("/topic/room/" + joinCode,  
            WebSocketResponse.success(responses));  
}
```
### Inside SimpMessagingTemplate
```java
@Override  
public void convertAndSend(D destination, Object payload, @Nullable Map<String, Object> headers,  
       @Nullable MessagePostProcessor postProcessor) throws MessagingException {  
  
    Message<?> message = doConvert(payload, headers, postProcessor);  
    send(destination, message);  
}

// send -> ... -> AbstractMessageChannel.send()
@Override  
public final boolean send(Message<?> message, long timeout) {  
    Assert.notNull(message, "Message must not be null");  
    Message<?> messageToUse = message;  
    ChannelInterceptorChain chain = new ChannelInterceptorChain();  
    boolean sent = false;  
    try {  

		// Call presend on custom interceptors
       messageToUse = chain.applyPreSend(messageToUse, this);  
       if (messageToUse == null) {  
          return false;  
       }  
       
		// Deliver the message to every registered MessageHandler
		// SubProtocolWebSocketHandler.handleMessage is called
       sent = sendInternal(messageToUse, timeout);

		// Call postsend on custom interceptors
       chain.applyPostSend(messageToUse, this, sent);  
       chain.triggerAfterSendCompletion(messageToUse, this, sent, null);  
       return sent;  
    }  
    catch (Exception ex) {  
       chain.triggerAfterSendCompletion(messageToUse, this, sent, ex);  
       if (ex instanceof MessagingException messagingException) {  
          throw messagingException;  
       }  
       throw new MessageDeliveryException(messageToUse,"Failed to send message to " + this, ex);  
    }  
    catch (Throwable err) {  
       MessageDeliveryException ex2 =  
             new MessageDeliveryException(messageToUse, "Failed to send message to " + this, err);  
       chain.triggerAfterSendCompletion(messageToUse, this, sent, ex2);  
       throw ex2;  
    }  
}
```
### SubProtocolWebSocketHandler.handleMessage() is called
```java
@Override  
public void handleMessage(Message<?> message) throws MessagingException {  

	// 1. Extract the session id from the message
    String sessionId = resolveSessionId(message);  
    if (sessionId == null) {  
       if (logger.isErrorEnabled()) {  
          logger.error("Could not find session id in " + message);  
       }  
       return;  
    }  

	// 2. Find that session
    WebSocketSessionHolder holder = this.sessions.get(sessionId);  
    if (holder == null) {  
       if (logger.isDebugEnabled()) {  
          // The broker may not have removed the session yet  
          logger.debug("No session for " + message);  
       }  
       return;  
    }  
  
    WebSocketSession session = holder.getSession();  
    try {  
      // 3. Send to the client through the protocol handler
     findProtocolHandler(session).handleMessageToClient(session, message);  
    }  
    catch (SessionLimitExceededException ex) {  
       try {  
          if (logger.isDebugEnabled()) {  
             logger.debug("Terminating '" + session + "'", ex);  
          }  
          else if (logger.isWarnEnabled()) {  
             logger.warn("Terminating '" + session + "': " + ex.getMessage());  
          }  
          this.stats.incrementLimitExceededCount();  
          clearSession(session, ex.getStatus()); // clear first, session may be unresponsive  
          session.close(ex.getStatus());  
       }  
       catch (Exception secondException) {  
          logger.debug("Failure while closing session " + sessionId + ".", secondException);  
       }  
    }  
    catch (Exception ex) {  
       // Could be part of normal workflow (for example, browser tab closed)  
       if (logger.isDebugEnabled()) {  
          logger.debug("Failed to send message to client in " + session + ": " + message, ex);  
       }  
    }  
}
```
### StompSubProtocolHandler.handleMessageToClient() (the actual send)
```java
@Override  
@SuppressWarnings("unchecked")  
public void handleMessageToClient(WebSocketSession session, Message<?> message) {  
    // ... omitted
    
    // Preserve ordering
    Runnable task = OrderedMessageChannelDecorator.getNextMessageTask(message);  
    if (task != null) {  
       Assert.isInstanceOf(ConcurrentWebSocketSessionDecorator.class, session);  
       ((ConcurrentWebSocketSessionDecorator) session).setMessageCallback(m -> task.run());  
    }  

	// Actually send to the client
    sendToClient(session, accessor, payload);  
}

```

```java
private void sendToClient(WebSocketSession session, StompHeaderAccessor stompAccessor, byte[] payload) {  
    StompCommand command = stompAccessor.getCommand();  
    try {  
       byte[] bytes = this.stompEncoder.encode(stompAccessor.getMessageHeaders(), payload);  
       boolean useBinary = (payload.length > 0 && !(session instanceof SockJsSession) &&  
             MimeTypeUtils.APPLICATION_OCTET_STREAM.isCompatibleWith(stompAccessor.getContentType()));  
	    // Hand off to the Tomcat/Jetty container
       if (useBinary) {  
          session.sendMessage(new BinaryMessage(bytes));  
       }  
       else {  
          session.sendMessage(new TextMessage(bytes));  
       }  
    }  
    catch (SessionLimitExceededException ex) {  
       // Bad session, just get out  
       throw ex;  
    }  
    catch (Throwable ex) {  
       // Could be part of normal workflow (for example, browser tab closed)  
       if (logger.isDebugEnabled()) {  
          logger.debug("Failed to send WebSocket message to client in session " + session.getId(), ex);  
       }  
       command = StompCommand.ERROR;  
    }  
    finally {  
       if (StompCommand.ERROR.equals(command)) {  
          try {  
             session.close(CloseStatus.PROTOCOL_ERROR);  
          }  
          catch (IOException ex) {  
             // Ignore  
          }  
       }  
    }  
}
```

## Key points
### SubProtocolWebSocketHandler
- **SubProtocolWebSocketHandler** is the core component that **bridges WebSocket and Spring Messaging**
- Implements WebSocketHandler
	- Called by the WebSocket container (Tomcat/Jetty)
	- Handles **client → server** messages
	- Converts **WebSocketMessage → Spring Message**
- Implements MessageHandler
	- Registered as a subscriber on **clientOutboundChannel**
	- Handles **server → client** messages
	- Calls Tomcat/Jetty to convert **Spring Message → WebSocket frame**

### Presend/PostSend in ChannelInterceptor
- Input messages (clientInboundChannel):
	- preSend → @MessageMapping runs → postSend
- Output messages (clientOutboundChannel, sent from a controller):
	- preSend → sent to client → postSend
- So sending one chat message runs preSend/postSend once on the inbound channel and once more on the outbound channel