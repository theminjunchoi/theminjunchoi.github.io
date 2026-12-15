---
title: "Introducing ZzolBot: handing ops diagnosis to an LLM safely"
date: 2026-05-10 09:24:21
updated: 2026-10-06 23:29:55
publish: true
tags:
  - ZZOL
  - LLM
  - ZZOLBot
  - tool-calling
  - security
series: ZZOL Dev Log
---
"Room A4BX is stuck."

Whenever a message like that came in, a developer would stop what they were doing and open Grafana. They'd search by joinCode, follow the last request flow in Tempo, and check Redis Stream lag. About 10 minutes each time, several times a day. We'd stop in the middle of writing code or debugging and walk the same route again.

I wanted to get rid of that repetition. I wanted a setup where a developer asks in plain language and a bot calls the tools on its own and comes back with a diagnosis. The result is ZzolBot.

The starting point for this post was the write-up from Toss Place's data analytics team about their [data bot 'PANDA'](https://toss.tech/article/da-assistant-panda). PANDA hands data analysts' ad-hoc analysis requests to an LLM. Our problem was the ops monitoring stack rather than data, but the idea of "passing a repeated pattern to a bot" was the same.

## The route developers kept repeating

Before ZzolBot, two situations kept coming up.

**When a one-line "the room is stuck" came in, we had to open the monitoring tabs from scratch.** If a report said "the mini-game in room B7CD isn't progressing," we'd open Grafana, search by joinCode, follow the last request flow in Tempo, see whether Redis Stream lag was building up, and check whether there were PENDING records left in the outbox event table. Just figuring out where the problem was took 10 to 20 minutes. Stopping work, opening tabs, and walking the same route again happened several times a day.

**Even a single simple number required connecting to the server directly.** To answer something like "how many users have signed up so far?", we had to SSH into the production server, start mysql, and run the query by hand. It wasn't even diagnosis, just pulling some data, but the path to it was long and slow.

In both cases, **the data was already there.** The information we needed was already inside the system. The problem was that getting it out had to go through a person's hands, and those hands were walking the same route every time. Automating that repetition was where ZzolBot started.

## ZzolBot's 7 tools

ZzolBot reaches operational data through 7 tools. Each tool connects to a different system.

| Tool | Role | Connects to |
|---|---|---|
| `room_state` | Look up room state and players by joinCode | Production DB |
| `outbox_events` | Look up lost events and failed retries | Production DB |
| `sql_query` | Free-form SQL for operational stats | Production DB |
| `redis_stream_status` | Look up how much is queued in Redis Stream | Redis |
| `loki_logs` | Error logs by time range + joinCode | Loki API |
| `tempo_traces` | Analyze request flow and latency | Tempo API |
| `prometheus_query` | Metric values via PromQL | Prometheus API |

The three domain tools (room_state, outbox_events, sql_query) query the production DB directly. They take over the work developers used to do after SSHing in. The other four connect to the monitoring stack we had already built, through its HTTP APIs or a Redis client. No new infrastructure was added; the tools plug into the existing stack.

## How ZzolBot works

When ZzolBot gets a question, the LLM (Gemini) calls a tool, looks at the result, and decides what to do next, and it repeats that loop. The LLM walks the route a person used to walk: open Grafana, check Tempo, query the DB. What we did was give the LLM tools and put guards around them so they run safely.

The overall flow looks like this.

```mermaid
flowchart TD
    Q([Developer question]) --> AC[Build context<br/>asOf, seed, PII session]
    AC --> FS[Pick few-shot examples<br/>shuffle by question hash]
    FS --> RL[Start ReAct loop<br/>up to 8 iterations]
    subgraph Loop[ReAct Loop]
        direction LR
        LLM[Gemini] -->|tool call| TE[Run tools in parallel]
        TE -->|raw result| PM[PII masking]
        PM -->|masked result| LLM
    end
    RL --> Loop
    Loop -->|final answer| D([Save diagnosis])
```

## What I only learned after building it

At first I thought it would be simple. Give the LLM some tools, ask a question, and the diagnosis would be done.

Once I actually built it, three problems showed up right away.

**The LLM called too many tools.** To check the state of a single room, it called room_state, redis_stream_status, loki_logs, and tempo_traces all at once. It called every tool, including ones it didn't need, and response time went past 20 seconds. Waiting for it took longer than opening Grafana myself.

**The same question got different diagnoses.** If you asked "tell me the state of room A4BX" in the morning, it looked at outbox events first; in the afternoon, it looked at redis stream first. When the diagnosis order changes, the conclusion changes too. An ops bot loses trust the moment the same question gets a different answer.

**We couldn't just run the SQL the LLM wrote.** In early testing, the LLM wrote SQL that queried a sensitive authentication table. Running LLM-generated SQL without validation was no different from leaving the production DB open.

The bot couldn't go into production until these three were solved. Most of the main features started from these failures.

## Main features

### Different tools for different kinds of questions

How to choose tools is spelled out in the system prompt. If the question has a room code (joinCode), call room_state first; if it's a stats or aggregation question, use sql_query; if it's about the overall system state, look at redis, prometheus, and loki without a room code. The LLM doesn't decide from the context of the question on its own. We wrote a decision tree into the prompt and made the LLM follow it.

Having only 7 tools is itself a design decision. The fewer tools there are, the fewer ways the LLM can make a wrong choice, and the more predictable the bot's route is.

### Making the LLM understand our ops vocabulary

The LLM doesn't know what "the room state is PLAYING" means. It doesn't know what "DEAD_LETTER" means either. I put a zzol domain glossary into the system prompt.

- joinCode: 4-character room entry code (uppercase letters + digits, e.g. A4BX)
- Room state lifecycle: READY → PLAYING → SCORE_BOARD → ROULETTE → DONE
- Mini-game types: CARD_GAME, RACING_GAME, LADDER_GAME, SPEED_TOUCH, BLOCK_STACKING, BLIND_TIMER
- DEAD_LETTER: an event that used up all its retries and finally failed

Now we can ask in the words we use every day and the LLM can work out which tool to call. It's the same work the Toss PANDA post describes as "connecting business language to data."

### The same question should give the same diagnosis

An ops bot loses trust if the same question gets a different answer. In the early version, the diagnosis order changed and the conclusion changed with it. ZzolBot pins this down in three ways.

- Set values that keep the LLM's creativity to a minimum (temperature 0.1, topP 0.1)
- Inject a fixed seed into every LLM call. The seed is computed from `question text + IDs of the selected few-shot examples + time truncated to the minute`
- Truncate asOf to the minute. The same question within a short window gets the same answer; the same question much later gets a different answer.

The reason for not using a fully fixed 0 is that the Gemini API isn't fully deterministic even with a seed, and we wanted to leave a little variety in tool calls.

### Personal data is replaced before it reaches the LLM

Since operational data has to be sent to an external LLM (Gemini), handling personal data like email and IP addresses is a must. Instead of plain masking (`***`), ZzolBot uses deterministic tokenization.

Within a session, the same email is always replaced with the same token (`[EMAIL_a3f9]`), and the same IP with the same token (`[IP_2b1c]`). Unlike plain masking, this lets the LLM reason about whether a series of actions came from the same user. At the same time, the original values never leave the system.

When the session ends, the token mapping is gone, and since each session has a different seed, the same email becomes a different token in a different session. Even if an answer leaks, it can't be linked to records from other sessions.

PII masking is applied once before tool results are passed to the LLM, and once more when the final answer is saved to the DB. Even if a tool pulls out raw data, neither the LLM nor the storage ever sees the original.

### SQL written by the LLM goes through 4 layers of checks

In early testing, the LLM wrote SQL that queried a sensitive authentication table. If LLM-generated SQL runs without validation, there's no telling which tables will be exposed. The `sql_query` tool goes through these 4 layers of defense.

1. **Only a single SELECT is allowed** - The query is parsed with an SQL parser (JSqlParser), and anything that isn't a single SELECT is rejected. That blocks INSERT/UPDATE/DELETE/DROP, and it also blocks several statements chained together
2. **Table whitelist** - Only tables on the allow list get through. Sensitive authentication and OAuth tables were never on the list
3. **Column blacklist** - Sensitive columns like provider_user_id and refresh_token are blocked individually even if their table is allowed
4. **No full-row selects + automatic LIMIT** - Wildcards like `SELECT *` aren't allowed; columns must be listed explicitly. If there's no LIMIT or it's above the allowed value, it's capped at 1000 rows automatically

With these guards, querying through ZzolBot is actually safer than connecting to the DB directly. A direct connection can see any table and any column, but the ZzolBot path can't go outside the whitelist.

### The bot doesn't affect the main service

In a real-time mini-game service, when ZzolBot repeatedly makes LLM calls and runs tools in parallel, that load must not affect the game server. I isolated it in two ways.

Tools run on a separate virtual thread pool, physically separate from the Tomcat web server's thread pool. No matter how many tools the bot calls at once, it doesn't take threads that handle game requests.

On the DB side, there are two layers. Queries run by the sql_query tool get a MySQL engine-level execution time limit (`MAX_EXECUTION_TIME`) injected as a hint. If a query runs long, the DB engine kills it itself, so it doesn't hold a connection for a long time. A Spring transaction timeout is set as well, as a second layer.

### At most 8 iterations, and fail fast

The loop where the LLM calls a tool, looks at the result, and decides what to do next must not run forever. ZzolBot caps it at 8 iterations. The number 8 comes from the number of tools. There are 7 tools, so even in the worst case where each tool is called in its own iteration that's 7, and adding the final answer makes 8 a natural upper limit. The cap is set so the bot has room to spare in real use.

If it goes past 8, it returns "The analysis was too complex to finish. Please make your question more specific." Failing fast is better than letting it run to the end.

### Answers marked good shape the next answer

ZzolBot doesn't use static examples. It keeps the 20 most recent answers the team gave a 👍 as a pool, and for the next question it picks 5 from that pool and passes them to the LLM as examples of "for this kind of question, answer like this."

Picking the 5 is deterministic too. The pool is shuffled using the question text as the seed, and the first 5 are taken. The same question always gets the same 5, so determinism holds.

The better the bot's answers, the better the pool, and the better the pool, the better the bot. It's a self-reinforcing loop.

```mermaid
flowchart TD
    Q([Developer question]) --> Bot[ZzolBot]
    Bot -->|diagnosis| Op[Developer]
    Op -->|GOOD rating| Pool[(Few-shot pool\n20 most recent)]
    Pool -.->|5 used for next question| Bot
```

### Enforcing the answer format

Even an accurate diagnosis is hard to verify if the format is different every time. The system prompt enforces two formats.

- **Room diagnosis**: diagnosis → query basis → likely cause
- **Stats query**: query result → query basis (SQL used, list of tools)

The query basis always includes asOf (the reference time of the analysis), requestId, and the list of tools used. This lets us reproduce the result exactly when we check again at the same point in time or when another teammate verifies it.

## How it's used in practice
As in the example above, if you ask "tell me how many users have signed up so far," it writes and runs the query itself and replies like this.
![[Pasted image 20260511234255.png]]

If you ask what's going on in a particular room right now, it calls room_state, queries the DB with joincode=L6UX, analyzes the state of that room, and answers.
![[Pasted image 20260511234530.png]]

Before, breaking off from your work and walking the monitoring route from the start took 15 minutes. The bot takes around 40 seconds. It also matters that it isn't a black box. The answer records which tools the bot checked, so if a diagnosis looks suspicious, you can follow the same route yourself.

## How the team reacted

After we rolled ZzolBot out to the team, the most common use was simple state lookups.

When a CS inquiry like "the add-friend feature doesn't work!" came in, we used to SSH into the server and run mysql. Once ZzolBot's sql_query tool took over that pattern, our work got interrupted by simple state lookups noticeably less often.

## What's next

ZzolBot only has read-only tools for now. We're looking at frequently repeated ops actions (force-closing a specific room, triggering event republishing, and so on) as the next step. For write access, though, I want to always have one developer confirmation step. I think the developer should be the last safety net when the bot makes a wrong call.

I plan to put more per-mini-game diagnosis know-how into the prompt. Right now it works from a general diagnosis flow like "if an event was lost, look at the Outbox; if processing was delayed, check Redis Stream." Adding game-specific patterns like "if disconnects happen often in Racing Game, look at X first" should make diagnoses more accurate.

For an ops bot to keep getting better, **the feedback loop has to stay alive.** What's left is to keep reminding the team that their GOOD/BAD ratings shape the next answer.

## Closing

The biggest thing I took from building ZzolBot is that a better model was not what we needed to get an ops bot into production.

The first version worked, but we couldn't put it in production. The LLM called too many tools it didn't need, the same question got different diagnoses, and it wrote SQL that touched sensitive tables. A smart model and a safe bot turned out to be separate problems.

The boundary of 7 tools, guaranteed determinism, PII tokenization, and the 4-layer SQL guard are what made it possible to put ZzolBot into production.

Using AI well doesn't necessarily mean using the best model or writing the most complex prompt. What mattered in the end was pinning down the actual pain point in the domain and shaping everything around the LLM so it could work safely in that spot. ZzolBot is one result of that process.
