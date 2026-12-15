---
title: "From a single server to a distributed setup: moving to a scalable architecture"
date: 2025-10-13 09:44:21
updated: 2026-03-02 16:27:33
publish: true
tags:
  - Woowa Tech Course
  - ZZOL
  - redis
  - multi-instance
  - pub/sub
series: ZZOL Dev Log
---
## Target TPS for a single instance
Coffeebbang is a game-based real-time service, so it uses WebSocket for two-way communication between users. With WebSocket, the server keeps each client's subscription state in memory per session. Unlike a REST API, the connection stays open and the server has to handle event broadcasting and message routing over it. As the number of concurrent users grows, the message processing queue backs up, and the result is a message processing bottleneck that shows up as response delays.

Early on, when the service ran as a single instance, I ran load tests to measure how much throughput one EC2 instance (AWS t4g.small) could handle. I gradually increased the thread pool sizes for WebSocket request handling (Inbound) and response sending (Outbound), along with the TPS, and took the point just before latency started rising from context switching overhead. That gave the following optimal values.
#### Inbound thread pool
- 32 core and max threads
- Queue size 2048
- P99 latency 113ms at 373 TPS
#### Outbound thread pool
- 16 core and max threads
- Queue size 4096
- P99 latency 92ms at 2800 TPS

With these settings, about 250 users can be connected at the same time. What happens if more users show up?

## Options for a distributed setup
On a limited budget, you look at scaling out before scaling up. But that brings another problem. Right now the service keeps game session data only **in memory**, without a DB. That means every user in the same game session has to keep their **WebSocket connection on the same instance**.

If we simply scale out without thinking about this, users in the same game session can end up connected to different instances. Each instance would then have a different game state, and **game synchronization would break**.

These are the approaches we could consider to solve this.

1. **Real-time state sync with MySQL**: save every game state change to MySQL immediately, and have each instance query the DB as the game runs
2. **Redis as a remote cache**: use Redis as a shared session store so every instance reads the same game state
3. **Local cache + Redis Pub/Sub sync**: each instance keeps a cache in local memory, and state change events are broadcast over Redis Pub/Sub to keep them in sync

The pros and cons of each compare like this.

#### 1. Real-time state sync with MySQL

**Pros**
- Data is persisted, so game state can be recovered even after a server restart
- Can be done without any new learning curve
- Transactions keep the data consistent

**Cons**
- **Disk I/O on every action**, so latency spikes. That's fatal for a real-time game
- As concurrent users grow, the DB connection pool runs out and **becomes a bottleneck**
- Spreading the DB load eventually needs read replicas or sharding, which adds complexity

#### 2. Redis as a remote cache

**Pros**
- Reads come straight from memory with no disk I/O, so it's faster than MySQL
- Every instance looks at a single Redis, so **state consistency comes for free**
- Session data can expire automatically with a TTL

**Cons**
- Every request goes over the network, so there's **network latency** compared to local memory
- **Serialization/deserialization overhead on every request**. The more complex the object structure, the worse the performance hit
- If Redis goes down, the whole service goes down, so there's a **SPOF (Single Point of Failure)** risk
- A Redis Cluster setup adds cost and operational complexity

#### 3. Local cache + Redis Pub/Sub sync

**Pros**
- Reads are served from local memory, giving **the fastest response time**. No network round trip and no serialization/deserialization
- Redis is used only to propagate sync messages, so its load stays minimal
- If Redis has a temporary outage, the service can keep running on the local cache

**Cons**
- Pub/Sub propagation delay can cause **temporary data inconsistency (eventual consistency)**
- High implementation complexity. Cache invalidation logic has to be designed carefully
- If a message is lost, synchronization can break

### Redis as a remote cache

Users in a game interact with each other a lot, and handling that through an RDBMS like MySQL wasn't realistic in terms of latency. Nobody on the team had worked with Redis before, so we decided to adopt it partly as a learning exercise too.

While deciding between options 2 and 3, we chose to **implement both and compare their performance**, starting with option 2.

#### How it works

All game session data is stored in a **central Redis**, and the server instances keep no data in local memory. Instead, whenever game logic runs, it reads and updates the data in Redis.

#### Example flow

```
1. User A sends a "select card 1" action
2. Server 1 reads the game session data from Redis and deserializes it into a Java object
3. Business logic runs (apply card effects, update game state, etc.)
4. The changed object is serialized and saved to Redis
5. Every server instance reads and deserializes the changed Redis data, then broadcasts it to its connected users
```

#### Problems

The biggest problem with this approach is that **serialization and deserialization happen constantly**. Since game logic has to go through Redis every time it runs, there's overhead like this:

- **Reads**: read from Redis → deserialize → run business logic
- **Writes**: read from Redis → run business logic → serialize → save to Redis

The more complex the domain objects are (nested objects, collections, and so on), the faster serialization cost grows. Our game session object holds several layers of data, such as the player list, the selected menu, and mini-game state, and a single round of serialization or deserialization took several milliseconds.

After finishing the implementation, I ran about 300 tests locally and found they **took more than twice as long as the original in-memory approach**. For a real-time game, that much of a slowdown directly hurts the user experience, so it was a serious problem.

This structure also **puts too much load on Redis**. Since all game logic has to go through Redis, as concurrent users grow, Redis is likely to become a bottleneck before the application servers do.

### Local cache + Redis Pub/Sub sync
In the end, we switched the implementation to option 3.

#### How it works

Each server instance **keeps game session data in local memory (an in-memory cache)**, and when the state changes, **the change event is broadcast to the other instances over Redis Pub/Sub**. When an instance receives the message, it updates its own local cache.

#### Example flow

```
1. User A sends a "select card 1" action (connected to server 1)
2. Server 1 reads the game session data from local memory (no deserialization needed)
3. Business logic runs (apply card effects, update game state)
4. Server 1 publishes the change event to Redis Pub/Sub
5. Servers 2 and 3, which subscribe to the same game session, receive the message
6. Each server updates its local cache and broadcasts to its connected users
```

#### How it differs from option 2

The biggest difference is that **reads are served from local memory**.

- Option 2: network round trip + serialization/deserialization every time
- Option 3: reads are served immediately from local memory, and a Pub/Sub message is published only on writes

Option 2 always has to go through Redis, whether it's reading or writing game state. With option 3, **the data is already local**, so every read that happens while business logic runs is handled right away with no network involved.

#### Performance results

Running the same 300 tests showed **almost the same performance as the original single-instance in-memory approach**. Serialization and deserialization were still needed when publishing and reading events, but the payloads were much smaller than in option 2, so the overhead was small.


## References

### Official Redis docs

- [Redis Pub/Sub](https://redis.io/docs/latest/develop/pubsub/) - official Pub/Sub guide
- [RESP Protocol Specification](https://redis.io/docs/latest/develop/reference/protocol-spec/) - official RESP protocol specification
- [Redis GitHub - pubsub.c](https://github.com/redis/redis/blob/unstable/src/pubsub.c) - Pub/Sub implementation source code
