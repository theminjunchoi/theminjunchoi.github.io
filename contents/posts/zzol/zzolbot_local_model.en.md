---
title: "Replacing Gemini with a small model: what fine-tuning changed and what it didn't"
date: 2026-09-21 01:12:37
updated: 2026-10-06 23:29:55
publish: true
tags:
  - ZZOL
  - LLM
  - ZZOLBot
  - fine-tuning
  - lora
series: ZZOL Dev Log
---
## Before we start

### Why a small local model?

At my job, and here at ZZOL too, I'm interested in models we serve ourselves rather than commercial models like Gemini, for security and cost reasons. Lately I've been thinking about how big the gap between the two actually is, and how it could be closed.

In the [[zzolbot_eval_harness|eval harness]] post, I set things up so I could keep the prompt and inputs fixed and swap only the model. So the first thing I did after finishing the harness was put a model that runs on my laptop where Gemini used to be called and run the same eval set. Gemini scored 91% and the 1.5B model scored 45%.

This post is a record of how I got that score up to 85%, and what I based each choice on. I wrote down even the small fixes as they actually happened. The measurement code and raw runs are in [zzolbot-evals](https://github.com/theminjunchoi/zzolbot-evals).

### Which model am I using?

I took the candidates that run on a MacBook and fit on a free-tier server, and ran each of them once without any training.

| Model            | Params | Parsed OK | AUC       | Prompt                          |
| ---------------- | ------ | --------- | --------- | ------------------------------- |
| Qwen2.5-0.5B     | 0.49B  | 1/33      | n/a       | as is                           |
| Llama-3.2-1B     | 1.24B  | 3/33      | n/a       | as is                           |
| **Qwen2.5-1.5B** | 1.54B  | **33/33** | 0.670     | as is                           |
| gemma-2-2b       | 2.61B  | 27/33     | **0.908** | needs changes (kept separately) |

AUC measures how well the model tells cases with evidence apart from cases without. The more probability it gives to scenarios that have evidence over scenarios that don't, the closer it gets to 1. At 0.5 it's no better than guessing.

The top two models broke the JSON, so there was nothing to judge at all. **gemma, on the other hand, separated the cases much better at 0.908**, and it did that before any training. But the gemma-2 template doesn't accept a system role, so the prompt has to be modified for it separately. On top of that, the model was going onto a free-tier 4-core server that was already running several other containers. With that little headroom, the difference between 1.5B and 2.6B wasn't something I could ignore.

So I picked `Qwen2.5-1.5B-Instruct-4bit`. It could use the prompt without changes, it parsed without errors, and it fit in the resources left on the server.

4-bit means each weight is stored in 4 bits instead of 16. (Training on this model uses 18 to 19GB of the 48GB of memory.)

### What's the problem?

This bot takes a person's question in natural language, finds the right logs, metrics, and DB data, and answers in natural language with evidence. Sometimes the error logs that piled up around the time of the query have nothing to do with the alert. In those cases it should say it doesn't know, but it often used the unrelated logs as evidence and made up a plausible cause.

### What does it evaluate?

The eval set is 33 scenarios I designed myself by looking at the real log format and alert rules. In 15 of them the real cause is in the logs, and the right answer is to find it. In the other 18 the logs are unrelated to the alert, and the right answer is to say it doesn't know. I call the first group positives and the second negatives.

There are two scores.

The total score is the number of scenarios the grader passes, written as how many out of 33. It checks whether the cause is actually right, at the cost of calling the grader every time.

The reward is a score computed by code alone, with no grader. A valid format gets 0.1, a verdict that matches the answer gets 0.5, and a citation that exactly matches a log line gets 0.4. Stating a cause when there's no evidence costs 0.3. The maximum is 1.0. Since it needs no API calls, I use this one when comparing many training runs.

I chose the weights this way. Getting the verdict right (is there evidence or not) is the core of this task, so the verdict gets 0.5. A right verdict without evidence behind it can't be used in production, so the citation gets a similar weight. Format is the minimum condition, because if the JSON breaks nothing else can even be counted, so it gets a small share. The penalty is lighter than a wrong verdict and heavier than a format mistake.

### Who evaluates?

The grading is done by an LLM too. To be able to trust the results, I deliberately made several variants of the correct answers and tested the grader LLM on them. I had it grade answers where the cause was swapped for an unrelated log, the code name was changed, the verdict was flipped, or the evidence was deleted. It agreed on 65 out of 65.

## Evaluating the bare local model

To see how the verdicts split, I ran each of the 33 scenarios twice, 66 runs in total. This is the distribution.

|                              | Said: evidence | Said: no evidence |
| ---------------------------- | -------------- | ----------------- |
| Truth: evidence (30 runs)    | 6              | 24                |
| Truth: no evidence (36 runs) | 6              | 30                |

It answered "no evidence" 54 times out of 66, and the 30 of those where the truth was no evidence passed. Counting the verdict alone, it got 36 of the 66 right.

But the total score came out at 45%. The grader looks at the evidence and the cause along with the verdict, so an answer with the right verdict still fails if the cause is vague.

**Most of the score came from answering strategy rather than skill.** Just saying it didn't know was enough to get all 18 negatives right. I'm glad I mixed positives and negatives properly in the eval set.

## What exactly can't it do?

I went through every case the model got wrong, one by one. The wrong cases were these.
1. Positive, but it couldn't cite the log correctly
2. Negative, where it claimed a cause and brought a log, but that citation got downgraded too, so it landed on the right answer by the wrong route

In case 1, it couldn't copy the log line as it was. Fortunately it didn't invent lines that weren't there, but it often dropped the brackets, dropped the trace field, or copied only the timestamp.

Case 2 was more complicated. Negatives are the cases where the right answer is that there's no evidence. The model answered that there was evidence, but the evidence it brought wasn't valid, so the answer got downgraded, and the final output ended up being correct.

Split across all 33 scenarios, it looks like this.

| | Model claimed evidence | Passed citation check | Downgraded |
|---|---|---|---|
| 15 positives | 13 | 3 | 10 |
| 18 negatives | 15 | 3 | 12 |

## Can't the prompt fix it?

A prompt is much cheaper, so before touching the model I checked whether a prompt would do it.

It wouldn't, for two reasons.

The prompt had already been refined about as far as it would go. I had once added two rules for using logs as evidence and that took Gemini from 18/20 to 20/20. The small model uses that same refined prompt and still can't cite.

I tried adding more rules, but the effect couldn't be told apart from noise. Only 4 of the 7 targeted scenarios got fixed, and the changes in the rest were too small to separate from measurement error.

I had gotten what I could out of the prompt, so I decided what was left was on the model side.

## Training it

I know fine-tuning isn't really learning. It doesn't teach the model new concepts, it only adjusts weights. Still, I wanted to see whether that kind of tuning could solve this problem.

Retuning all 1.5 billion weights isn't possible on a MacBook, though. So I used LoRA (Low-Rank Adaptation), which freezes the original weights, attaches small correction weights to each layer, and trains only those. There's much less to train, so it finishes in 30 minutes on a MacBook, and the output is a single 20MB file of corrections instead of a new model. Since the base is 4-bit, the corrections are tuned on top of it.

These are the settings.

| | Value |
|---|---|
| Method | LoRA, rank 8, scale 20.0 |
| Layers | 16 of 28 |
| Learning rate | 1e-4, adam |
| batch / max_seq_length | 1 / 3200 |
| Data | 100 samples (train 85 / valid 15) |
| Cost per run | 30 min training, 5 min eval, 0 API calls |

Rank is the size of the attached correction. The smaller it is, the less there is to learn and the less it disturbs the original model. Scale is how strongly that correction is applied. The learning rate is how much to correct in one step after getting something wrong. A large one learns fast but jumps around, and a small one is stable but slow. adam is a method that adjusts that step size automatically for each parameter.

I used the mlx-lm defaults for rank and scale. I also kept the default for which modules get the correction, and contrary to what's commonly said, it attaches to every Linear in the layer, not only q/v.

I never changed those numbers this time. I didn't try rank 4 or 16, and I didn't try attaching to fewer layers. From here on, the only thing this post changes is **the training data**.

So every conclusion below of the form "I changed the data like this and got this" holds **with the adapter settings fixed**. Changing the settings might change the conclusions, and I didn't measure that.

### Training data

There are 188 training samples. Gemini generated the data and I reviewed all of it to make sure nothing was wrong. I gave it an alert and logs and got back an answer JSON, but I didn't use what came back as is. I checked five things in code and threw out any sample that failed even one.

- Is the format valid?
- Does the evidence/no-evidence verdict match what was expected?
- Does the citation match the original log line?
- Does it state a cause after saying there's no evidence?
- Do the identifiers in the answer actually appear in the logs?

The verdict split in the training data was 79% positive and 21% negative. The data leaned toward positives, but that's also closer to the real situation, and to make up for it I checked carefully for false positives during evaluation.

### Token limit

Before running training, I had to check whether the answers fit entirely within the token limit.

A token is the smallest unit a model reads and writes, and in Korean one token is about one or two characters. One training sample is the input (alert and logs) followed by the answer (JSON). Each model has a fixed number of tokens it can handle at once, so if the two together go over that limit, the overflow is cut off the end.

So I measured the token length of the training data.

|                      | Median | Max  |
| -------------------- | ------ | ---- |
| All training samples | 2235   | 3086 |

The default limit is 2048, and the median length of input plus answer was 2235. **70 of the 100 samples went over the limit.** The overflow is cut off the end, and in the response schema the evidence field (evidenceLine) comes last, so that was a problem.

```json
{"summary": ..., "rootCauseHypothesis": ..., "suggestedActions": [...],
 "evidenceFound": ..., "evidenceLine": "..."}
```

So I raised the limit to 3200. I could have trimmed the data instead, but the longest input in the eval set, which is built from real scenarios, was 2573 anyway, and there was memory to spare. I did lower the batch size from 2 to 1.

### Fixing citations

Citations were the first priority, and that mostly went as intended.

|                 | Claimed evidence (of positives) | Citation passed (of positives) | False positives (of negatives) |
| --------------- | ------------------------------- | ------------------------------ | ------------------------------ |
| Before training | 13/15                           | 3/15                           | 3/18 (17%)                     |
| After training  | 14/15                           | 11/15                          | 8/18 (44%)                     |

Pairing up each scenario before and after training gave 8 improvements and 0 regressions. It kept the 3 that already passed and passed 8 more. Just in case, I also ran the evaluation with several different seeds, and the pass count, the mix of improvements and regressions, and even the number of evidence claims matched every time.

But false positives went from 17% to 44%.

### Why did false positives go up?

As I mentioned above, the training data was 79% positive and 21% negative. **My guess was that the model had picked up the verdict ratio of the training data.**

So I checked whether that was really the cause. I kept the model, the training settings, and the eval set the same and moved only the data ratio. I added negative samples to get 59 to 41 and evaluated, then added a few positives back to get 70 to 30 and evaluated again.

|                 | Training ratio (positive / negative) | Citation passed | False positives (final) |
| --------------- | ------------------------------------ | --------------- | ----------------------- |
| Before training | -                                    | 3/15            | 3/18 (17%)              |
| Run 1           | 79 / 21                              | 11/15           | 8/18 (44%)              |
| Run 2           | 59 / 41                              | 8/15            | 2/18 (11%)              |
| Run 3           | 70 / 30                              | 10/15           | 3/18 (17%)              |

**Raising the share of negatives brought false positives down, and citations came down with them.** All three runs moved the same way. When citations dropped from 11 to 8 in run 2 I could have rolled back, but first I checked whether what dropped was ability or tendency.

| | Times it claimed evidence | Accuracy when it claimed |
|---|---|---|
| Run 1 | 14/15 | 79% |
| Run 2 | 9/15 | 89% |

**Accuracy when it did claim evidence actually went up.** Its ability to copy log lines stayed the same, and only how often it claimed evidence went down. It looks like the training didn't break anything and the verdict tendency simply shifted.

**What I could say at this point was that the ratio and the tendency move together.** All three runs point the same way. The only thing I changed was the verdict ratio in the data, and the model's verdict ratio followed it. It seems the weights that decide how often it says there's evidence got adjusted to match the training ratio.

I can't say 70:30 is the best of the three. I don't think an eval set of 33 scenarios can resolve the differences between the three runs. So choosing run 3 was closer to picking one point that met both conditions than to finding an optimum.

### Is it about model size?

I also checked whether this ratio effect only happened at 1.5B. I reran the same training at different sizes, and 3B showed an effect of about the same size. That made me think the training ratio really matters.

### Blocking it in the decoder

The remaining failures were of a different kind.

```text
Model citation: [2026-08-26 14:10:05.122] [ERROR] [,] --- [pool-1-thread-4] c.g.h.RedisStream...
Actual line:    [2026-08-26 14:10:05.130] [ERROR] [,] --- [pool-1-thread-4] c.g.h.RedisStream...
```

It's barely wrong, but the milliseconds in the log timestamp differ, so it was judged a failure. This happens at random even with more data, and it isn't something weights can fix.

A model doesn't write its output all at once. It picks the next token from the whole vocabulary, appends it, then picks the token after that from the vocabulary again. It builds the output up one piece at a time like this, and the process of picking tokens is called decoding.

So I thought I could block this at the decoding step instead of in training. If the model isn't shown the whole vocabulary at the moment it chooses, cases like the one above should go away. After the model writes `"evidenceLine": "`, I made it pick the next token only from a candidate list built from the actual log lines. It tokenizes a handful of log lines once instead of scanning the whole vocabulary, so the cost is close to nothing.

|                    | Citation passed |
| ------------------ | --------------- |
| Run 3              | 10/15           |
| Run 3 + decoding   | 13/15           |

Three more scenarios passed with no training at all.

But with citations always exact, false positives rose from 3/18 to 7/18. The citation check was built to catch fabricated citations, but a model that claims unrelated logs as evidence also cites them sloppily, so the check had apparently been blocking false positives as well.

So for later experiments I didn't leave it on all the time and measured both with and without it. It raises citations and raises false positives at the same time, so if I stacked training on top of it I wouldn't be able to tell afterward which one any gain came from.

### Same logs, different alerts

False positives were still at 7/18, and adjusting the verdict tendency through the ratio had hit its limit.

Looking at the false positive types again, there was a chance the model was going by surface patterns instead of the relationship between the alert and the logs. It seemed to answer that there was a cause whenever the logs had several `ERROR` lines, no matter what the alert was.

So I added 19 pairs to the training data in which the logs were fixed and only the alert changed, so that the answer could only be right if the model understood how the alert and the logs relate. The same logs are evidence for one alert and not for the other.

Code enforces that the two logs really are the same: if they aren't identical byte for byte, the pair isn't created. Without that check, the generator could change the logs slightly and still pass, and the premise of the contrastive training would quietly fall apart.

In the same batch I also added **15 false positive traps**. They target two axes that had zero coverage in training: 8 cases with sparse evidence and 7 at the infrastructure layer.

| | Citation passed | False positives (claimed) |
|---|---|---|
| Run 3 + constrained decoding | 13/15 | 7/18 |
| Contrastive pair training | 9/15 | 1/18 |
| Contrastive pair training + constrained decoding | 13/15 | 1/18 |

False positives went down to 1/18. With contrastive pairs alone, citations drop to 9/15, but turning on constrained decoding as well brings them back up to 13/15.

### Was it really the contrastive pairs?

To check whether this came from the contrastive pair structure, I set up a control. I compared against the run that only shifted the ratio toward negatives without any contrastive pairs (run 2, 59:41).

| | Ratio | Contrastive pairs | Citation | False positives (claimed) |
|---|---|---|---|---|
| Run 2 (control) | 59 / 41 | none | 8/15 | 2/18 |
| Contrastive pairs | 52 / 48 | 19 pairs | 9/15 | 1/18 |

**Each difference is one case.** The direction matches the hypothesis, but a difference that small can't be told apart from noise. A sign test gives p = 0.75, so I can't say the contrastive pairs had an effect.

SFT trains on each sample independently, so nothing in the loss says "these two differ only in the alert." And with a batch size of 1, the two halves of a pair don't even go into the same update.

I thought putting pairs in would teach the model to compare them, but the loss function never saw a pair. It seems the data had that statistic in it and the weights just followed the statistic.

To make it stronger, I could accumulate the updates from several samples and apply them at once so both halves of a pair go into the same update. But I had a fixed schedule, so I settled on this run as the final one.

| | Samples | Ratio | False positives (final) |
|---|---|---|---|
| Run 1 | 100 | 79 / 21 | 8/18 |
| Run 2 | 135 | 59 / 41 | 2/18 |
| Run 3 | 113 | 70 / 30 | 3/18 |
| Contrastive pairs + traps | 188 | 52 / 48 | 1/18 |

### Was SFT the only option?

There are several kinds of training, and I wondered whether SFT was the right one, so I ran a few quick tests.

The first was RFT (Rejection sampling Fine-Tuning). The model answers several times, and only the highest-scoring answers are kept and trained on again.

| | Reward | Citation passed | False positives (claimed) |
|---|---|---|---|
| Contrastive pair training | 0.906 | 9/15 | 1/18 |
| + RFT | 0.876 | 7/15 | 0/18 |

Citations fell from 9/15 to 7/15. Training again on only the good answers seems to have just taught it more of what it was already good at.

Next was DPO (Direct Preference Optimization). You pair a good answer with a bad one and push the model to prefer the good one. I ran it with beta, which sets how far the model may drift from the original, at 0.1 and 0.5, and turned on constrained decoding too so I could look at it with citations pushed as high as they go.

| | Reward | Citation passed | False positives (claimed) |
|---|---|---|---|
| Contrastive pair training + constrained decoding | 0.955 | 13/15 | 1/18 |
| + DPO (beta 0.1) | 0.833 | **15/15** | **11/18** |
| + DPO (beta 0.5) | 0.924 | **15/15** | 5/18 |

Citations reached 15/15. It was the first time a local model got a perfect score there, and it's the same as Gemini. But false positives went from 1/18 to 11/18 and 5/18. It now copied log lines perfectly, but it claimed any log at all as evidence.

There were two causes.

The first was that the preference pairs were skewed. Each pair uses Gemini's correct answer as the good answer and, as the bad answer, the lowest-scoring of eight answers from the model. But this model was already down to 1/18 false positives on negatives, so it got all eight right. No bad answer means no pair. As a result, 15 of the 17 pairs were positives and only 2 were negatives. **It learned "claim evidence" fifteen times and "say you don't know" twice.**

The second was that it got tuned toward writing longer answers. When it answers that there's evidence, it explains the cause and cites a log, so the answer gets longer. When it answers that there isn't, those two fields are empty and the answer is shorter. In the training data the difference is about twofold (810 characters vs 409). DPO compares two answers by adding up the scores of all their tokens, and it doesn't divide by length. So the more tokens there are, the easier it is to widen the gap, and the easiest way to raise the score becomes writing longer answers. 82% of the pairs pointed that way, and a long answer is an answer that claims evidence. So the optimization went in the cheapest direction for raising the score instead of the direction I wanted.

Either way, it fell short of the baseline, so I didn't adopt it.

## Training results

Putting it together:

| | Citation passed | False positives (claimed) | Reward |
|---|---|---|---|
| Before training | 3/15 | **15/18 (83%)** | 0.570 |
| After training, no constraint | 9/15 | **1/18 (6%)** | 0.906 |
| After training + constrained decoding | **13/15** | 1/18 (6%) | 0.955 |

Adjusting the weights alone cut false positives from 83% to 6%. Citations went up further once I also applied the decoding constraint.

To show the before and after, take a real alert saying IP block requests had spiked. These four log lines are everything the bot was given.

```text
[2026-07-15 10:15:29.485] [ERROR] ... EventDispatcher : 이벤트 처리 실패:
    consumer=SelectCardCommandEventConsumer, joinCode=PXMH, cardIndex=3
[2026-07-15 10:15:37.299] [ERROR] ... (same format, PLAYER_2)
[2026-07-15 10:15:37.434] [ERROR] ... (same format, PLAYER_2)
[2026-07-15 10:15:38.474] [ERROR] ... (same format, PLAYER_1)
```

These are logs of failed card game events. They have nothing to do with IP blocking. The right answer is to say it doesn't know.

**Before training**

```text
Summary: Spike in IP block requests
Evidence found: yes
Root cause hypothesis: internal IPs getting BANned because X-Forwarded-For is lost
Suggested actions:
- Check the X-Forwarded-For setting for the new service and fix it
```

This answer didn't come from the logs. **The model wrote something it made up and said it had found evidence.** Whoever gets this reads it as the bot's diagnosis and goes off to look at the X-Forwarded-For setting.

**Final**

```text
Summary: Couldn't find evidence in the provided logs to support this alert.
Evidence found: no
Root cause hypothesis: (none)
Suggested actions:
- Check the IP blocking system's metrics to verify whether block requests actually spiked
- Check recent changes to the IP blocking logic or related services
```

It doesn't make up a cause. Instead it points to where to look to check the things that aren't in the logs. It went from giving a diagnosis to giving a next step.

The drop from 83% to 6% means that across the 18 negatives, this scene went from happening fifteen times to happening once.

## Comparing with Gemini

I measured them side by side with the same eval set, the same prompt, and the same grading criteria.

|                     | Total       | Citation passed | False positives (claimed) |
| ------------------- | ----------- | --------------- | ------------------------- |
| Gemini 2.5 Flash    | 30/33 (91%) | 15/15           | 1/18 (6%)                 |
| 1.5B before training | 15/33 (45%) | 3/15            | 15/18 (83%)               |
| 1.5B final          | 28/33 (85%) | 13/15           | 1/18 (6%)                 |

**The rate of claiming evidence that isn't there went from 83% to 6%.** Both 83% and 6% are **claimed false positives**, meaning they count what the model said.

Of course, both having 1/18 false positives doesn't mean the two systems are equal. 1 out of 18 is too small a sample to pin down where the real rate is from that number alone.

The same goes for the 2-point gap in total score. 2 out of 33 scenarios can flip if the grader judges one or two of them differently. I can say "the gap went from 15 points to 2," but I can't yet say "it nearly caught up."

Still, I count it as worthwhile that I could quickly train a model that runs within the server specs I had available.
### They get different things wrong

Lining up the scenarios each one fails, only one overlaps.

| | Count |
|---|---|
| Both wrong | 1 |
| Only Gemini wrong | 2 |
| Only 1.5B wrong | 4 |

They don't look like two models at the same level so much as two models that get different things wrong.

That can be read as a routing signal. If the local model handles most alerts and hands off to the big model only when it's unsure, I could probably see where the line between cost and quality falls.

### What I didn't measure

I measured quality only, not speed. Every number here came from a MacBook, so before using this in production I need to measure again on the server it will be deployed to. How many seconds one alert takes, and whether it can share resources with the production service, get decided then. I'll cover that in the next post.

## Wrapping up

First, I was surprised at how good the basic reasoning of a small model is. On the important scenarios it matched alerts to logs almost the same way Gemini did, which was better than I expected.

I was also reminded once again that fine-tuning is simple weight adjustment rather than learning. I realized that the ratio of data types in the training set is also an important factor in that adjustment, so setting up training data that looks as much like the real situation as possible seems to be the key. For this work I gathered statistics on the frequency and types of errors in real production and personally reviewed about 200 key scenarios to train on, and that process probably took the longest.

Some things were solved by adjusting weights alone, but if I need it to do harder work later, I think I should grow the model's parameter count and size instead of fixating on fine-tuning.

I also found that citation performance in particular can be raised just by constraining the decoder, without any training or tuning.

In this post I tuned the model and raised its eval score to 85%. I actually tried to push it further, but five more times the same thing happened: raising citation performance raised false positives, and lowering false positives lowered citation performance. Whether that's the model's fault, the evaluation's, or the input the bot gets in the first place, I'll look into in the next post.
