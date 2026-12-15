---
title: Query optimization, from 36 seconds down to 1
date: 2026-02-5 09:44:21
updated: 2026-03-02 16:30:51
publish: true
tags:
  - ZZOL
  - query
series: ZZOL Dev Log
---
I worked on improving dashboard API performance in `ZZOL (formerly Coffeebbang)`, our project at Woowa Tech Course (a Korean software bootcamp). The API that looks up the top racing game players was far too slow, so this post records how I tracked down the cause and fixed it.

## The problem

After loading data into the dev environment and calling the API, the response was far too slow. I checked the query execution plan with `EXPLAIN ANALYZE`.

```
-> Table scan on mg (cost=20588 rows=199800) (actual time=0.238..463 rows=200000 loops=1)
-> Aggregate using temporary table (actual time=34947..34947 rows=599999 loops=1)
```

There were two problems.

1. A full scan of the `mini_game_play` table (200,000 rows)
2. A 600,000-row temporary table being built and then sorted

The query was joining 3 tables over 1.2 million rows of data, so of course it was slow.

## Query flow before optimization

```
mini_game_result (1.2M rows)
    ↓
JOIN mini_game_play (full scan of 200K rows)
    ↓
JOIN player (600K rows)
    ↓
GROUP BY + ORDER BY (temporary table, 600K rows)
    ↓
LIMIT 5
```

**Execution time: 36,050ms (36 seconds)**

## Optimizations applied

### 1. Denormalization

I stored `mini_game_type` redundantly in the `mini_game_result` table.

```sql
-- Before: JOIN needed
SELECT ... FROM mini_game_result mr
JOIN mini_game_play mg ON mr.mini_game_play_id = mg.id
WHERE mg.mini_game_type = 'RACING_GAME'

-- After: JOIN removed
SELECT ... FROM mini_game_result mr
WHERE mr.mini_game_type = 'RACING_GAME'
```

**Why denormalization?**

I didn't think denormalization was always the answer. I decided on it after looking at the domain and the data distribution.

First, **mini_game_type never changes.** Once a mini-game is created, its type never changes. A racing game never turns into a card game. The biggest downside of denormalization is keeping the data consistent, and that problem goes away for a value that never changes.

Second, **mini_game_type has low cardinality.** Right now there are only two game types, `RACING_GAME` and `CARD_GAME`. Even as new game types are added, there will be a few dozen at most. In a case like this, storing it redundantly barely increases storage: varchar(20) × 1.2M rows = about 20MB.

Third, **reads vastly outnumber writes.** The dashboard API is a read API that admins call all the time. mini_game_result data, on the other hand, is INSERTed once when a game ends and that's it. If it's around 100 reads for every write, it makes sense to accept a little overhead on writes for the sake of read performance.

Fourth, **removing the JOIN makes a big difference.** The old query did a full scan of the `mini_game_play` table to get `mini_game_type`: a full scan of 200,000 rows, then filtering. With denormalization, the JOIN itself disappears, and the filtering happens directly on the single `mini_game_result` table.

### 2. Adding a composite index

```sql
CREATE INDEX idx_mini_game_result_type_created 
ON mini_game_result (mini_game_type, created_at);
```

**Why a composite index?**

I picked a composite index over a single-column one for a reason.
If you look at the dashboard API's query conditions, two conditions are always used together.

```sql
WHERE mini_game_type = 'RACING_GAME'
  AND created_at BETWEEN '2026-01-01' AND '2026-01-31'
```

What if there's only a single index on `mini_game_type`? It has to find the 600,000 RACING_GAME rows first, then filter those again by the created_at condition.

What if there's only a single index on `created_at`? It has to find this month's 120,000 rows first, then filter those again by mini_game_type.

What if there's a composite index on `(mini_game_type, created_at)`? The B-Tree finds the rows that are both RACING_GAME and from this month **in one go**. It only needs to read exactly 60,000 rows.

**Column order matters too.** `mini_game_type` comes first because it's an equality (=) condition. `created_at` is a range (BETWEEN) condition. The index is used efficiently only when it's built in the order equality condition → range condition. If you reverse it, the index scan stops at the range condition.

## Query flow after optimization

```
mini_game_result (index range scan → reads only 60K rows)
    ↓
JOIN player (PK lookup)
    ↓
GROUP BY + ORDER BY (temporary table, 60K rows)
    ↓
LIMIT 5
```

**Execution time: 1,173ms (1.2 seconds)**

## Before vs After

|Item|Before|After|Improvement|
|---|---|---|---|
|Execution time|36,050ms|1,173ms|**96.7%**|
|Number of JOINs|3|2|33% fewer|
|Scan type|Full scan (1.2M rows)|Index range scan (60K rows)|-|
|Temporary table|600K rows|60K rows|90% smaller|

## Where I went wrong along the way

### 1. The k6 load test results looked off

Before and After both came in at 5 to 6ms, with no difference. It turned out to be InnoDB buffer pool cache hits. When the same query is repeated, it's read from memory and comes back fast.

→ To see the real performance, I had to compare cold query times measured with `EXPLAIN ANALYZE`.

### 2. The index wasn't used even after I created it

At first I put all the data into the current month (January), and even with the index in place, the optimizer chose a full scan. It decided that "everything has to be read anyway, so a full scan is better."

→ I fixed it by spreading the data across a year and putting only 10% in the current month. I also had to refresh the statistics with `ANALYZE TABLE`.

## Key points

- **Denormalization**: it isn't always the answer. Decide based on how likely the value is to change, its cardinality, and the read/write ratio.
- **Composite index**: build it from the column combinations that are often used together in WHERE conditions, in the order equality condition → range condition.
- **EXPLAIN ANALYZE**: shows where the bottleneck is, using actual execution times.
- **Data distribution**: test data needs to look like the real production environment to give meaningful results.

