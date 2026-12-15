---
title: "Why did saveAll() send 9 INSERTs? The IDENTITY strategy trap and moving to bulk insert"
date: 2026-02-07 11:52:21
updated: 2026-08-12 21:07:10
publish: true
tags:
  - ZZOL
  - JPA
  - Hibernate
series: ZZOL Dev Log
---
When a mini-game ends, ZZOL saves the results of the 9 players to the DB. This save logic was running 18 queries per transaction, and the way it was built could lead to an exhausted connection pool at peak time. This post records how I brought the 18 queries down to 2.

## 18 queries hidden inside a for loop

When a `MiniGameFinishedEvent` is published, `MiniGameResultSaveEventListener` saves the results. The core of the existing code looked like this.

```java
for (Player player : room.getPlayers()) {
    PlayerEntity playerEntity = playerJpaRepository
            .findByRoomSessionAndPlayerName(roomEntity, player.getName().value());

    MiniGameResultEntity resultEntity = new MiniGameResultEntity(
            miniGameEntity, playerEntity, rank, score
    );

    miniGameResultJpaRepository.save(resultEntity);
}
```

With 9 people in a room, this loop runs 9 times. Each iteration does 1 SELECT + 1 INSERT, so a single transaction runs **18 queries in total**.

Those 18 queries mixed two separate problems. The SELECTs were a textbook N+1, looking up players from the same room one at a time. The INSERTs couldn't be batched because of JPA's IDENTITY strategy. Since the causes were different, each needed its own fix.

## Why this is dangerous - a connection pool exhaustion scenario

Traffic on this service is concentrated in a 20-minute lunch window (12:50 to 13:10). When several departments run games at the same time, 10 rooms finish around the same time, and at that moment 10 transactions start at once.

```
Peak Time Scenario (12:50 ~ 13:10)
==================================

  10 rooms finish simultaneously
    --> 10 transactions start

  Each transaction:
    9x SELECT (PlayerEntity lookup, one by one)
    + 9x INSERT (MiniGameResult save, one by one)
    = 18 queries per transaction

  Total: 10 x 18 = 180 queries

  HikariCP pool size: 10 (default)
    --> All 10 connections occupied for extended time
    --> Other requests starved
    --> connectionTimeout (30s) exceeded
    --> Cascading Failure
```

We were using the Spring Boot default for the HikariCP connection pool size (maximum-pool-size=10). While 10 transactions hold all 10 connections and run 18 queries each, every other request can't get a connection. Once the default connectionTimeout of 30 seconds passes, exceptions are thrown, Tomcat threads (max=200) block, and the failure cascades until the whole service stops responding.

What matters is **how long a single transaction holds a connection**. Fewer queries means a shorter hold time, and a shorter hold time lowers the risk of exhausting the pool. Whether it's SELECT or INSERT, the goal is to cut down the number of network round trips.

## From 9 SELECTs to 1 - fetching many rows with an IN clause

`findByRoomSessionAndPlayerName()` inside the for loop runs this query on every iteration.

```sql
SELECT * FROM player WHERE room_session_id = ? AND player_name = ?
```

With 9 players that's 9 queries. But all 9 belong to the same room. There's no reason to make 9 round trips for data that can be fetched in one go.

Fetching them with a `WHERE IN` clause takes a single query. In Spring Data JPA you can get this query just from the method naming convention.

```java
List<PlayerEntity> findByRoomSessionAndPlayerNameIn(
        RoomEntity roomSession, List<String> playerNames
);
```

If you turn the result into a `Map<String, PlayerEntity>`, the for loop can do the mapping in memory in O(1) without hitting the DB.

```java
Map<String, PlayerEntity> playerEntityMap = playerJpaRepository
        .findByRoomSessionAndPlayerNameIn(roomEntity, playerNames)
        .stream()
        .collect(Collectors.toMap(PlayerEntity::getPlayerName, Function.identity()));
```

That alone brings the SELECTs down from 9 to 1.

## From 9 INSERTs to 1 - why saveAll() doesn't work

With the SELECTs handled, it was time for the INSERTs. At first I thought it would be simple: collect the `save()` calls from the for loop into a List and insert them all at once with `saveAll()`. I changed the code and turned on Hibernate's SQL log.

```
Hibernate: insert into mini_game_result (...) values (?, ?, ?, ?, ?, ?)
Hibernate: insert into mini_game_result (...) values (?, ?, ?, ?, ?, ?)
Hibernate: insert into mini_game_result (...) values (?, ?, ?, ?, ?, ?)
...
```

The 9 separate INSERTs were still there in the log. The "save everything at once" in `saveAll()` refers to **a single call**, and doesn't mean **a single query**.

The cause is the PK strategy of `MiniGameResultEntity`.

```java
@Id
@GeneratedValue(strategy = GenerationType.IDENTITY)
private Long id;
```

`GenerationType.IDENTITY` hands PK generation over to MySQL's `AUTO_INCREMENT`. With this strategy, Hibernate **runs the INSERT immediately** when `persist()` is called. It needs the PK to register the entity in the persistence context, and under the IDENTITY strategy it can only learn the PK by actually inserting the row into the DB. Write-behind is impossible by design.

```mermaid
sequenceDiagram
    participant App as Application
    participant HC as Hibernate Context
    participant DB as MySQL

    Note over App,DB: SEQUENCE Strategy - Batching Possible
    App->>HC: persist(entity1)
    App->>HC: persist(entity2)
    App->>HC: persist(entity3)
    HC->>DB: INSERT entity1, 2, 3 (batch)
    DB-->>HC: OK

    Note over App,DB: IDENTITY Strategy - No Batching
    App->>HC: persist(entity1)
    HC->>DB: INSERT entity1
    DB-->>HC: PK=1
    App->>HC: persist(entity2)
    HC->>DB: INSERT entity2
    DB-->>HC: PK=2
    App->>HC: persist(entity3)
    HC->>DB: INSERT entity3
    DB-->>HC: PK=3
```

Under the hood, `saveAll()` just loops and calls `persist()`. With the IDENTITY strategy, every `persist()` sends its own INSERT right away, so you get the same result whether you use `saveAll()` or call `save()` in a for loop.

### Why I didn't switch to the SEQUENCE strategy

If the IDENTITY strategy is what blocks batching, why not switch to the SEQUENCE strategy? It would fix the root cause, but the change is too broad. MySQL doesn't support native sequences, so Hibernate creates a separate sequence table. We'd need a migration so the new keys don't collide with the PKs of existing production data, and it would also make this entity inconsistent with the other entities that use the same IDENTITY strategy. That wasn't a cost worth paying to optimize INSERTs for this one entity.

||JPA saveAll()|Switch to SEQUENCE strategy|JdbcTemplate batchUpdate()|
|---|---|---|---|
|Batch INSERT possible|No (IDENTITY strategy)|Yes|Yes|
|Scope of change to existing code|Minimal|Entity PK strategy + DDL + migration|Extend the Repository layer|
|JPA persistence context|Kept|Kept|Bypassed|
|Multi-row INSERT|No|Needs Hibernate config|Automatic with `rewriteBatchedStatements=true`|

I chose `JdbcTemplate.batchUpdate()`. It bypasses the JPA persistence context and does the batching directly at the JDBC level. What you give up are the first-level cache, dirty checking, and JPA Auditing features like `@CreatedDate`. But `mini_game_result` is append-only data: it's written once when a game ends and never modified after that. It doesn't need dirty checking, and for auditing a creation timestamp is enough. I set the creation timestamp myself with `LocalDateTime.now()` in the entity constructor. Given how this data is used, giving up those JPA features cost very little.

## batchUpdate() alone isn't enough - rewriteBatchedStatements

After switching to `JdbcTemplate.batchUpdate()`, I turned on MySQL's General Query Log to check. The INSERTs were still being logged one at a time.

`batchUpdate()` only collects PreparedStatements into a batch at the JDBC level. By default, MySQL Connector/J **sends that batch to the server one statement at a time**, so there are still N network round trips.

You have to turn on `rewriteBatchedStatements=true` for Connector/J to combine the INSERTs into a single multi-row INSERT statement right before sending them.

```
Without rewriteBatchedStatements:
  INSERT INTO ... VALUES (1, ...);
  INSERT INTO ... VALUES (2, ...);
  INSERT INTO ... VALUES (3, ...);
  --> 3 round trips

With rewriteBatchedStatements=true:
  INSERT INTO ... VALUES (1, ...), (2, ...), (3, ...);
  --> 1 round trip
```

You can put this setting in the JDBC URL as a parameter, but that's a hassle when the URL is managed per environment. If you declare it in the shared `application.yml` through HikariCP's `data-source-properties`, it applies to every profile at once, whether local, dev, or prod. **`batchUpdate()` and `rewriteBatchedStatements` always have to go together.** Either one on its own does nothing.

```yaml
spring:
  datasource:
    hikari:
      data-source-properties:
        rewriteBatchedStatements: true
```

The full set of changes covered in this post, including the switch to a SELECT IN clause, the bulk INSERT, and the rewriteBatchedStatements setting, is in [PR #1096](https://github.com/woowacourse-teams/2025-zzol/pull/1096).

## Results

Here is how the query count changed for 1 room with 9 players.

||Before|After SELECT optimization|After SELECT + INSERT optimization|
|---|---|---|---|
|SELECT (PlayerEntity lookup)|9|1 (IN clause)|1 (IN clause)|
|INSERT (MiniGameResult save)|9|9|1 (Bulk INSERT)|
|Total queries|18|10|**2**|

When 10 rooms finish at the same time: **180 → 20 queries.** About an 89% reduction.

```
After optimization:

  10 rooms finish simultaneously
    --> 10 transactions start

  Each transaction:
    1x SELECT IN (all players at once)
    + 1x Bulk INSERT (all results at once)
    = 2 queries per transaction

  Total: 10 x 2 = 20 queries (was 180)

  HikariCP pool size: 10 (default)
    --> Each connection held for ~2 queries
    --> Released quickly
    --> Other requests served without starvation
```

A transaction that used to run 18 queries one after another now runs only 2 and gives the connection back.

## Recap

With the IDENTITY strategy, batch INSERT doesn't happen even if you use `saveAll()`, because Hibernate runs the INSERT immediately at `persist()` time to get the PK. You can get around this with `JdbcTemplate.batchUpdate()`, but you only get a multi-row INSERT if MySQL Connector/J's `rewriteBatchedStatements=true` is set as well.

When reducing DB load, you have to look at the SELECTs along with the INSERTs. If you bring the INSERTs from 9 down to 1 and leave the 9 SELECTs alone, you've only solved half the problem. By applying the IN clause lookup and the bulk INSERT together, I compressed 18 round trips into 2.

The decision to give up JPA features should be based on what the target data is like. For append-only data that's written once and never modified, giving up the benefits of the persistence context costs little. This isn't something to apply to every entity; look at the write pattern and decide.
