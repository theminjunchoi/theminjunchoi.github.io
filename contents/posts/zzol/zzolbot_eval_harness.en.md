---
title: "Building an eval harness for ZzolBot: did changing the prompt actually make it better?"
date: 2026-06-21 15:24:34
updated: 2026-10-06 23:29:55
publish: true
tags:
  - ZZOL
  - LLM
  - ZZOLBot
  - evaluation
  - llm-as-judge
series: ZZOL Dev Log
---
In the previous [[zzolbot]] post, I built ZzolBot, which hands our operations workflow over to an LLM. A developer types one line like "Room A4BX is stuck" and the bot calls tools and comes back with a diagnosis.

After running the bot for a few days, though, a bigger worry came up.

**"How do I make sure this bot is diagnosing things correctly?"**

To improve diagnosis quality from here, I'd be tweaking the system prompt or upgrading the Gemini model, and the same question was bound to come up every time. Does the change I just made make the bot better, or does it quietly break it?

## A bigger worry after building the diagnosis bot

ZzolBot's diagnoses are produced by an LLM. And a system that depends on an LLM has a weakness that ordinary code doesn't.

**Change one line of the prompt or one model version, and quality can quietly get worse (a regression) without any signal.** With code, that gets caught by a compile error or a failing test. But a quality drop like "the bot used to point at the outbox and now only looks at Redis and says everything is fine" happens quietly, without a single red line.

And the only verification I had at that point was asking a few questions by hand and eyeballing the answers: "Hmm, seems to work?" That's going on gut feeling. I had already been through one case where a change in diagnosis order changed the conclusion too (the problem I fixed by making the order deterministic in [[zzolbot]]), so leaving future changes to gut feeling made me uneasy. Before working on the bot in earnest, I decided to build an evaluation baseline first.

Put in one sentence, the problem was this.

> **When I change the bot, I want to know from numbers, and not from gut feeling, whether diagnosis quality went up or down.**

## How do you turn "seems to work" into a score?

I considered three approaches.

**Option 1: a person spot-checks every time.** This is what I'd been doing. Every time the prompt changes, someone asks a few questions and judges the answers. It's subjective, it doesn't apply the same standard each time, and most of all it misses regressions. I didn't go with it.

**Option 2: ask the live system questions and grade the answers.** This runs the bot against the real production system and evaluates its answers. The problem is that the data the bot looks at (Loki logs, Redis queue depth, DB state) **changes every time**. Yesterday the correct answer might have been "DEAD_LETTERs piling up in the outbox are the cause", and today they've been reprocessed and cleared, so the correct answer to the same question is different. When the input moves, the score moves with it, and you can't tell whether a change came from the prompt or from the data. That rules it out as a comparison tool.

**Option 3: freeze only the external data the bot takes in, and call the LLM live.** This is what I went with.

The key point was this: **when I change the bot, what changes is the LLM's reasoning. The data it reads stays the same.** So in an evaluation, what should be frozen is "the external data the bot checks", and what should stay variable is "the LLM's reasoning".

For each scenario, I **freeze all the data the bot receives from outside (things like Loki logs and Redis state)** while working on that question, and during evaluation, when the bot calls a tool, it gets the frozen value back instead of hitting the real system. **The LLM (Gemini), on the other hand, is called for real.** That way:

- The input (external data) is frozen, so **the conditions are the same every time**, and the score doesn't move with the data.
- The LLM is live, so **the effect of changing the prompt or model shows up directly in the score.**

I wasn't trying to control the LLM. Taming it so that it gives the same answer every time is impossible to begin with. What I needed was to put the before and after versions under the same conditions and compare them, and freezing the external data is there to make that comparison possible.

> What if I froze the LLM too? That would make a complete regression test, but I'd lose exactly what I wanted to see: the effect of changing the prompt or model. So I froze only the external data and kept the LLM live.

**Grading went to another LLM (a judge).** If a person grades every time, I'm back to Option 1. Instead of writing out a full model answer, I write only a line or two of **grading criteria (a rubric): "the key point the answer must contain"**, and the judge gives PASS/FAIL based on whether the bot's answer has that point. It's a compromise that keeps labeling cost to a minimum while allowing the answer to be worded in different ways.

## How I built it

The eval harness has four parts: scenario definitions, replay to freeze the input, judge grading, and the overall run flow that ties them together.

### Scenario = question + frozen external data + grading criteria

The unit of evaluation is a **golden scenario**. Each scenario has three parts.

| Part | What | Who |
|---|---|---|
| **Question** | The question a person asks | Person |
| **Frozen external data** | The values the bot receives from outside while working on that question | Automatic (captured) |
| **Grading criteria (rubric)** | The key point the answer must contain | Person |

For example, in a "results aren't being applied" scenario, the question is "Mini-game results sometimes don't get applied. Please check.", the frozen external data is `outbox_events → {DEAD_LETTER: 32}` (accumulated event publishing failures), and the rubric is "correct if it points to event publishing failures, shown by the accumulated outbox DEAD_LETTERs, as the root cause; wrong if it says everything is fine".

That rubric is only correct when the external data says "32 DEAD_LETTERs". If the evaluation looked at live data and the DEAD_LETTERs had been reprocessed and cleared in the meantime, a bot that answered "everything is fine" would be right but still graded as wrong. **The question and the answer are a pair, so grading only works if the external data from that moment is frozen.**

Only someone who knows the domain can decide what the correct answer is, so a person writes the rubric. But **the external data is frozen automatically by letting the bot run once against live data**, so the only things a person fills in by hand are the question and a one- or two-line rubric.

### Freeze the input, evaluate only the reasoning

The trickiest part was fitting replay into the existing diagnosis loop, so that when the bot calls a tool it gets the frozen external data instead of the real system. I didn't want to tear up the diagnosis code (`ask`) for the sake of evaluation. So I **abstracted only the point where the diagnosis loop gets its external data**.

```java
// Tool "definitions" are always used as is; only tool "execution" is swapped.
public interface ToolResultSource {
    List<ToolExecutionResult> executeAll(List<ToolCallItem> calls, AskContext ctx);
}
```

- In production, `ToolExecutor` (real tool execution) implements this interface.
- In evaluation, `SnapshotToolResultSource`, which looks up results in the frozen external data, is plugged in instead.

```java
// For evaluation: look up results in the frozen external data instead of live.
private ToolExecutionResult resolve(ToolCallItem call) {
    return snapshot.find(call.toolName(), call.args())
            .map(content -> ToolExecutionResult.ok(call.toolName(), content))
            .orElseGet(() -> {
                missingCount++;                 // call not in the frozen data = coverage gap signal
                return ToolExecutionResult.fail(call.toolName(), "스냅샷에 없는 도구 호출");
            });
}
```

The only change to the existing `ask` was making it delegate to "live execution + session persistence". The controller and production behavior weren't touched. Evaluation runs the same diagnosis loop, injecting only a **frozen source** and a **non-persisting sink**. Because of that, evaluation doesn't pollute the production diagnosis history (`zzolbot_session`) either.

This brings an interesting signal along with it. When the bot calls a tool that isn't in the frozen external data, `missingCount` goes up. That means "this scenario doesn't cover enough of what the bot actually does", which is a hint for where to strengthen the scenario.

### Grading goes to another LLM

When the bot produces an answer, a **judge LLM** compares it with the rubric and grades it. I forced the grading result to be structured JSON rather than a natural-language review.

```json
{
  "accuracy": 5,                  // accuracy (0~5)
  "groundedness": 4,              // groundedness: did it actually cite the external data? (0~5)
  "hallucinationDetected": false, // did it make up tables or numbers that don't exist?
  "verdict": "PASS",              // overall pass/fail
  "rationale": "outbox DEAD_LETTER 누적을 근본원인으로 정확히 짚음"
}
```

There's a reason for splitting it into three axes.

- **Accuracy**: did it get the key point of the rubric?
- **Groundedness**: was the answer based on the external data? This separates an answer that was right by luck from one that got there from evidence.
- **Hallucination**: did it make up facts or numbers? This is the most dangerous failure mode for an operations bot, so it's checked separately.

For determinism, the judge also runs at temperature 0 with JSON responses forced. Judge calls go through a separate instance so they don't collide with the diagnosis bot's rate limit.

### Overall flow

Pressing "Run all" sends every golden scenario through this flow.

```mermaid
flowchart TD
    Run([Run all]) --> S{Loop over scenarios}
    S --> Snap[Load external data<br/>frozen input]
    Snap --> Ask[Run diagnosis loop<br/>external data=frozen, LLM=live]
    Ask --> Ans[Bot's diagnosis answer]
    Ans --> J[Judge LLM grading<br/>accuracy, groundedness, hallucination]
    J --> R[(Save result<br/>PASS / FAIL)]
    R --> S
    S -->|All done| Score([Report card<br/>passed/total])
```

The external data is frozen, and only the diagnosis LLM in the middle remains as a variable. So if I change the prompt or model and run it again, the effect shows up directly as **a difference in the report card score**.

```mermaid
flowchart LR
    A[baseline<br/>8/10] -->|Prompt change| B[prompt-v2<br/>6/10]
    B -.->|Regression detected!| Fix[Revert or improve]
```

For example, if `baseline 8/10` drops to `6/10` after a prompt change, **the regression is caught as a number.** The score takes the place of "seems to work?" judged by gut feeling. (I haven't touched the prompt or the model yet. I built this evaluation baseline first so those changes can be made safely.)

## In the end, people build the golden set

The weakest link in an eval harness is how the golden set gets filled. Grading only means something if there's a set of problems with known answers, and only someone who knows the domain knows those answers. (If the answers could be known automatically, there would be no need for the bot in the first place.)

I added two things to lighten that load.

**Freezing data with a single diagnosis.** When an operator has the bot diagnose a situation they actually ran into, the data the bot received from outside at that moment is frozen automatically. The person only writes a name and a one- or two-line rubric. **A situation you went through once becomes a permanent scenario as is.**

**Cold-start seeds.** So the problem set doesn't start out empty, I seeded it in advance with **typical system-wide failure scenarios**: accumulated outbox DEAD_LETTERs, Redis Stream processing delays, an NPE in the payment callback, OAuth 401s, and DB connection pool exhaustion.

The same idea from the ZzolBot in [[zzolbot]] applies here. ZzolBot had a self-reinforcing loop where "answers rated as good shape the next answer". The eval harness has a loop where "a failure you actually ran into becomes the next regression test". Incidents from production pile up as the bot's safety net.

## How it's used in practice


![[zzolbot-eval-scenarios.png]]
I added an evaluation tab to the admin dashboard. The scenario list and grading criteria are on one screen, and pressing "Run all" runs the grading in the background.


![[zzolbot-eval-run.png]]
When a run finishes, a one-line report card like `baseline / gemini-2.5-flash / COMPLETED / 5/5` is added. If I change the prompt or model and give the run a different label, I can compare scores per version side by side in the same table. In the screen above, `baseline` and `v2` are in the same table, so the two versions can be compared right away.


![[zzolbot-eval-detail.png]]
Clicking a row in the report card expands each scenario to show **what the bot actually answered** and **why the judge graded it that way**. With only a score, you can't tell why something is a FAIL, but seeing the answer and the judge's reasoning together makes it obvious where the prompt needs work.

## Thoughts

While building the eval harness, my thinking changed at one point.

At first I thought of **reproducibility** as "the same question always gets the same answer". On top of an LLM, that's close to impossible by nature. Live data changes, and Gemini isn't fully deterministic even with a seed. If you hang on to that, you never get anywhere.

So I changed what I meant by reproducibility. **Instead of "get the same answer again", it became "make two versions comparable under the same conditions".** By freezing only the external data, I didn't get perfect determinism, but I did get comparability. And for improving an operations bot, comparability was what I actually needed.

One more thing. When I first built ZzolBot, the biggest thing I took away was that "what an operations bot needs is safe boundaries more than a better model". After building the eval harness, I'd add one line to that: **to trust the bot, you have to be able to measure whether it's doing its job.** If the diagnosis bot is "an LLM that watches over operations", the eval harness is "something that watches whether that LLM is watching properly".

**Turning the LLM's output into quantitative scores** instead of impressions in natural language was the biggest change that let me improve the operations bot with data instead of gut feeling.
