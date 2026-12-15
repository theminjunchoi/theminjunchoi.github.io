---
title: Syncing real-time messages across multiple servers with Redis Pub/Sub
date: 2025-10-14 09:44:21
updated: 2026-03-02 16:28:01
publish: true
tags:
  - Woowa Tech Course
  - ZZOL
  - redis
  - pub/sub
series: ZZOL Dev Log
---
This continues from the previous post, [[infra_design]]!
## Redis pub/sub

Once you understand how Redis Pub/Sub works, it becomes clear why it fits real-time game sync.

### Inside Redis

The Redis server is written in C, and Pub/Sub runs on very simple data structures internally. The server's `redisServer` struct keeps the following Pub/Sub information in memory:

```c
struct redisServer {
    dict *pubsub_channels;  // hash table: channel name → list of subscribers
    list *pubsub_patterns;  // linked list of pattern subscribers
    // ...
}
```

When a client runs `SUBSCRIBE room.events`, Redis looks up the channel in the `pubsub_channels` hash table and adds the client to its subscriber list. Later, when a `PUBLISH room.events {...}` message comes in, Redis finds the channel in the hash table in O(1), walks the subscriber list, and sends the message to each one.

### How a message flows

Let's take a player changing their Ready state in Coffeebbang as an example.

#### 1. The client sends a message over WebSocket

```javascript
// sent from the browser
stompClient.send('/app/room/ABC123/update-ready', {}, JSON.stringify({
  joinCode: "ABC2",
  playerName: "홍길동",
  isReady: true
}));
```

#### 2. The Spring WebSocket controller receives it

```java
@MessageMapping("/room/{joinCode}/update-ready")
public void broadcastReady(@DestinationVariable String joinCode, 
                          ReadyChangeMessage message) {
    final PlayerReadyEvent event = new PlayerReadyEvent(
        joinCode, 
        message.playerName(),
        message.isReady()
    );
    roomEventPublisher.publishEvent(event);
}
```

Spring parses the message that came in over STOMP and routes it to the controller. The controller then creates a `PlayerReadyEvent` domain event, and the event ID and timestamp are generated automatically at that point.

#### 3. RedisTemplate's convertAndSend()

```java
public <T extends RoomBaseEvent> void publishEvent(T event) {
    redisTemplate.convertAndSend(roomEventTopic.getTopic(), event);
}
```

`RedisTemplate` is an abstraction layer provided by Spring Data Redis. Internally, it runs these steps in order.

```java
// what RedisTemplate does internally
public void convertAndSend(String channel, Object message) {
    // 1. serialize the channel name: "room.events" → byte[]
    byte[] rawChannel = "room.events".getBytes(StandardCharsets.UTF_8);
    
    // 2. serialize the message object: PlayerReadyEvent → JSON → byte[]
    GenericJackson2JsonRedisSerializer serializer = ...;
    byte[] rawMessage = serializer.serialize(event);
    // result: {"eventId":"uuid-123","joinCode":"ABC2","playerName":"홍길동","isReady":true,...}
    
    // 3. hand off to the Lettuce connection
    connection.publish(rawChannel, rawMessage);
}
```

#### 4. Lettuce converts it to RESP

Lettuce is an asynchronous Redis client built on Netty. To talk to Redis, it has to convert the command into Redis's own protocol, **RESP (REdis Serialization Protocol)**.

RESP is Redis's standard wire protocol, a simple text-based one. Each data type is marked by the character it starts with:

- `*` : Array
- `$` : Bulk String (prefixed with its length)
- `:` : Integer
- `+` : Simple String
- `-` : Error

For example, the command `PUBLISH room.events {"data":"..."}` is converted like this:

```
*3\r\n
$7\r\n
PUBLISH\r\n
$11\r\n
room.events\r\n
$152\r\n
{"eventId":"uuid-123","joinCode":"ABC2","playerName":"홍길동","isReady":true,...}\r\n
```

Reading it:

- `*3`: an array with 3 elements
- `$7`: a 7-byte string → `PUBLISH`
- `$11`: an 11-byte string → `room.events`
- `$152`: a 152-byte string → the JSON message

Here is what that looks like inside Lettuce

```java
// inside Lettuce
public Long publish(byte[] channel, byte[] message) {
    // encode as RESP
    CommandArgs<byte[], byte[]> args = new CommandArgs<>(codec)
        .addKey(channel)   // room.events
        .addValue(message); // JSON message
    
    Command<byte[], byte[], Long> command = commandBuilder.publish(args);
    
    // send asynchronously through Netty
    return dispatch(command);
}
```

Lettuce writes the RESP bytes into a Netty `ByteBuf` and sends them asynchronously.

#### 5. Asynchronous networking in Netty

Netty is an asynchronous networking framework built on Java NIO. Lettuce uses Netty for **non-blocking I/O** and **connection reuse**.

```java
// inside Netty (simplified)
Channel channel = getChannel(); // TCP connection to the Redis server

// write RESP data into a ByteBuf
ByteBuf buffer = channel.alloc().buffer();
buffer.writeBytes(respProtocolBytes);

// send asynchronously
ChannelFuture future = channel.writeAndFlush(buffer);

// return right away without waiting for the result (non-blocking)
future.addListener(writeCompleteListener);
```

Internally, Netty uses **event loop** threads to handle I/O for many connections efficiently. A single thread can manage thousands of connections at once, which is far more efficient than the traditional approach of creating a thread per connection.

In the end, the data goes out to the Redis server over a TCP socket.

#### 6. How the Redis server handles the message

The Redis server runs on a **single-threaded event loop**. How can it handle thousands of concurrent connections without multithreading? The answer is **I/O multiplexing**.

**What is I/O multiplexing?**

With traditional blocking I/O, calling `read()` makes the thread wait until data arrives. Handling 1000 clients takes 1000 threads, and the context switching between them hurts performance.

I/O multiplexing lets **one thread watch many sockets at the same time**. System calls like `epoll` on Linux and `kqueue` on BSD/macOS provide this.

How it works:

1. Register hundreds or thousands of sockets with `epoll`
2. Call `epoll_wait()` → wait until an event happens (data arrives, socket becomes writable, and so on)
3. When an event happens, it returns which sockets the events happened on
4. Run `read()` or `write()` only on those sockets
5. Go back to `epoll_wait()` and wait for the next event

This is how Redis handles tens of thousands of requests per second on a single thread.

```c
// Redis event loop (simplified)
void aeMain(aeEventLoop *eventLoop) {
    while (!eventLoop->stop) {
        // call epoll_wait() - wait until an event happens
        numevents = aeApiPoll(eventLoop, tvp);
        
        for (int j = 0; j < numevents; j++) {
            aeFileEvent *fe = &eventLoop->events[eventLoop->fired[j].fd];
            
            // read event (client sent data)
            if (fe->mask & AE_READABLE) {
                fe->rfileProc(eventLoop, fd, fe->clientData, mask);
            }
            
            // write event (ready to send to the client)
            if (fe->mask & AE_WRITABLE) {
                fe->wfileProc(eventLoop, fd, fe->clientData, mask);
            }
        }
    }
}
```

When a client sends a `PUBLISH` command:

```c
// 1. read data from the socket (simplified)
void readQueryFromClient(aeEventLoop *el, int fd, void *privdata, int mask) {
    client *c = (client*) privdata;
    
    // read data from the TCP socket
    nread = read(fd, c->querybuf + qblen, readlen);
    
    // parse RESP
    processInputBuffer(c);
}

// 2. run the PUBLISH command (simplified)
void publishCommand(client *c) {
    // c->argv[1] = "room.events" (channel name)
    // c->argv[2] = JSON message
    
    int receivers = 0;
    
    // look up the channel in the pubsub_channels hash table (O(1))
    dictEntry *de = dictFind(server.pubsub_channels, c->argv[1]);
    
    if (de) {
        list *subscribers = dictGetVal(de);
        
        // walk the subscriber list (O(N), N = number of subscribers)
        listNode *ln;
        listIter li;
        listRewind(subscribers, &li);
        
        while ((ln = listNext(&li)) != NULL) {
            client *subscriber = ln->value;
            
            // append the message to each subscriber's output buffer
            addReplyPubsubMessage(subscriber, c->argv[1], c->argv[2]);
            receivers++;
        }
    }
    
    // reply to the publisher: how many clients received it
    addReplyLongLong(c, receivers);
}

// 3. actually send the data in the output buffer (simplified)
void writeToClient(int fd, client *c, int handler_installed) {
    while (clientHasPendingReplies(c)) {
        // send to the TCP socket with the write() system call
        nwritten = write(fd, c->buf + c->sentlen, c->bufpos - c->sentlen);
        
        if (nwritten <= 0) break;
        
        c->sentlen += nwritten;
    }
}
```

Redis doesn't store the message at any point in this process. As soon as it receives the message, it appends it to the subscribers' output buffers and sends it. This is the **fire-and-forget** model, designed to keep delivery as close to real time as possible.

#### 7. The subscriber receives and handles it

When the Lettuce client on each server instance receives the message, it decodes the RESP and passes it to Spring's `MessageListener`.

```java
@Override
public void onMessage(Message message, byte[] pattern) {
    // 1. convert the message body to a String
    String body = new String(message.getBody());
    
    // 2. extract the eventType
    RoomEventType eventType = extractEventType(body); // PLAYER_READY
    
    // 3. deserialize the JSON into a Java object
    PlayerReadyEvent event = objectMapper.readValue(body, PlayerReadyEvent.class);
    
    // 4. delegate to the handler
    RoomEventHandler handler = handlerFactory.getHandler(eventType);
    handler.handle(event);
}
```

#### 8. Running the business logic

```java
@Override
public void handle(PlayerReadyEvent event) {
    // look up the Room in local memory (no network call)
    Room room = roomQueryService.getByJoinCode(new JoinCode(event.joinCode()));
    
    // find the Player
    Player player = room.findPlayer(new PlayerName(event.playerName()));
    
    // change state (local memory)
    player.updateReadyState(event.isReady());
    
    // update the local cache
    roomCommandService.save(room);
    
    // broadcast over WebSocket
    List<PlayerResponse> responses = room.getPlayers().stream()
        .map(PlayerResponse::from)
        .toList();
    
    messagingTemplate.convertAndSend(
        "/topic/room/" + event.joinCode(),
        WebSocketResponse.success(responses)
    );
}
```

The key point here is that **data lookups are handled immediately in local memory**. There's no network call and no serialization or deserialization. Redis acts only as a message broker that propagates change events.

#### 9. The client receives the result

Spring WebSocket encodes the message with STOMP and sends it to every WebSocket session subscribed to that room. Each browser receives the message and updates its UI.


```javascript
stompClient.subscribe('/topic/room/ABC123', (message) => {
    const response = JSON.parse(message.body);
    // {success: true, data: [{playerName: "홍길동", isReady: true}, ...]}
    
    updatePlayerList(response.data);
});
```

### Main characteristics and tradeoffs

#### Fire-and-forget

Redis Pub/Sub doesn't store messages. If there are no subscribers, or a subscriber misses a message because of a network problem, the message is lost. This is a design choice made for real-time delivery. Since Redis only delivers messages immediately and never stores them, latency is kept to a minimum.

For Coffeebbang, most events are short-lived state changes (Ready state, menu selection, and so on), so this behavior actually suited us. For cases where we absolutely couldn't lose messages, or where race conditions could happen, we used Redis Stream for some parts.

#### Network latency

The network hops in the whole message propagation path are:

1. Publishing server → Redis (TCP round trip)
2. Redis → subscribing servers (TCP round trip × N)

Within the same region, this adds roughly 1 to 5ms of delay, which is hard for a person to notice.
#### Communicating across language boundaries

One interesting thing is that this whole process **crosses the boundaries of several languages and protocols**.

- The Java application publishes an event
- Lettuce (Java) converts it to RESP
- It travels over the network to Redis (C)
- Redis handles it with C-level hash tables and linked lists
- It travels over the network again and is received by the subscriber's Lettuce (Java)
- It's turned back into a Java object and the business logic runs

Each language manages memory differently and uses different data structures, but they communicate reliably through a common interface, RESP. Thanks to this abstraction, developers can use Pub/Sub without knowing how Redis is implemented inside.

Still, you always have to keep in mind that every boundary crossing adds serialization, deserialization, and network cost. We chose this approach anyway because **reads are handled immediately in local memory, and only writes go over the network**. As a result, we were able to sync state across a distributed setup without losing performance.

## References

### Official Redis docs

- [Redis Pub/Sub](https://redis.io/docs/latest/develop/pubsub/) - official Pub/Sub guide
- [RESP Protocol Specification](https://redis.io/docs/latest/develop/reference/protocol-spec/) - official RESP specification
- [Redis GitHub - pubsub.c](https://github.com/redis/redis/blob/unstable/src/pubsub.c) - Pub/Sub implementation source

### Analyses of Redis internals

- [Redis Pub/Sub under the hood](https://jameshfisher.com/2017/03/01/redis-pubsub-under-the-hood/) - detailed walkthrough of the Redis Pub/Sub source (written by a Pusher engineer)
