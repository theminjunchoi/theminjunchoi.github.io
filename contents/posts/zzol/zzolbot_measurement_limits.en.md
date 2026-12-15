---
title: "Can the small model get any better? Why it stopped at 85%"
date: 2026-09-24 03:53:10
updated: 2026-10-06 23:29:55
publish: true
tags:
  - ZZOL
  - LLM
  - ZZOLBot
  - evaluation
series: ZZOL Dev Log
---

In the [[zzolbot_local_model|last post]] I got the 1.5B model's eval score up to 85%. I tried to push it further, but the same thing happened five times in a row: raising citations raised false positives, and fixing false positives dropped citations.

So I checked whether this was a limit of the model, a problem with how I was evaluating it, or a problem with the input the bot was getting.

## Is it the model's limit?

### Trial and error

| Attempt | What got better | What got worse |
|---|---|---|
| First training run (79:21) | Citations 3/15 → 11/15 | False positives 3/18 → 8/18 |
| Retrained with new ratio (70:30) | False positives 8/18 → 3/18 | Citations 11/15 → 10/15 |
| RFT | False positives 1/18 → 0/18 | Citations 9/15 → 7/15 |
| DPO | Citations 13/15 → 15/15 | False positives 1/18 → 5/18 |
| Time contrast pairs | Long logs 5/7 → 6/7 | Short logs 20/21 → 17/21 |

The prompt has a rule that says "if the lines are packed into a short time window, treat them as evidence even if there are only a few." The model was looking at the number of lines and ignoring the time. For the same alert, it accepted 10 lines as evidence and threw out 8 lines as too small a sample.

So I built 28 pairs where the log content stayed the same and only the timestamps changed, and trained on them. If 8 lines are packed into 3 minutes, they count as evidence. If the same 8 lines are spread over 6 hours, they don't. The idea was to make the model judge by timestamps too, instead of by line count alone. Even so, it got one more long-log scenario right but three more short-log scenarios wrong, and false positives went up from 1/18 to 5/18.

All five attempts looked like this, so I started to suspect the model wasn't improving and only the rate at which it said "there is evidence" was moving up and down.

### Did only the rate change?

It occurred to me that citation and false positive counts alone might not tell me whether the model got better or whether it just changed how often it answered "yes."

To look at it independently of that rate, I could use AUC, which I used to compare candidate models in the last post. AUC only checks whether the model gives higher probabilities to scenarios that do have evidence, so it stays the same even if the model changes how often it says there is evidence.

| Version | AUC |
|---|---|
| Before training | 0.670 |
| Ratio training (3rd run) | 0.902 |
| Contrast pair training | 0.933 |

If only the rate had changed, these three values would be the same, but they differ. At least across these versions, the model really did get better.

But these numbers come from 33 scenarios, so the gaps could be luck. I resampled the scenarios at random, repeated the same calculation 10,000 times, and looked at how much the gap moves around. Scenarios that come from the same alert are similar to each other, so I resampled by alert instead of by scenario.

| Comparison | AUC difference | Range it moves in (95%) |
|---|---|---|
| **Before training → contrast pair training** | **+0.263** | **+0.074 ~ +0.364** |
| Before training → ratio training | +0.227 | -0.167 ~ +0.459 |
| Ratio training → contrast pair training | +0.027 | -0.227 ~ +0.272 |

When the range spans from negative to positive, this data can't tell whether things got better or worse. From before training to contrast pair training, the whole range is positive, so that one is a real improvement, but the other two aren't.

### What did each attempt actually do?

The model outputs a probability that there is evidence, and if that probability is above 0.5 it answers "evidence found." Moving that 0.5 to 0.3 or 0.8 changes how often it says there is evidence. So if I look at accuracy at 0.5 together with accuracy at the best-fitting threshold, I can tell whether each attempt changed the model's skill or only the rate.

I picked the best-fitting threshold by choosing it on 32 scenario types and scoring on the remaining one, repeated 33 times. If you score on the same data you used to pick the threshold, the score comes out inflated.

| Version | AUC | Accuracy at 0.5 | Accuracy at best threshold |
|---|---|---|---|
| Before training | 0.670 | 52% | 70% |
| Ratio training (3rd run) | 0.902 | 72% | 91% |
| Contrast pair training | 0.933 | 91% | 88% |
| Time contrast pairs | 0.900 | 82% | 85% |
| DPO | 0.874 | 85% | 82% |

- Ratio training raised AUC from 0.670 to 0.902. The model got more capable
- Ratio training also reaches 91% just by moving the threshold, and contrast pair training is already at 91% at 0.5. Contrast pair training looks more like it tuned the rate than improved the model
- Time contrast pairs and DPO actually lowered AUC a little

When I computed ranges for these three, though, all of them span from negative to positive, so none of this is settled. With 33 scenarios I can't tell which of the four trained versions is better.

One thing is certain: contrast pair training doesn't get past 91% no matter where the threshold goes. It outputs probabilities that are almost always close to 0 or 1, so moving the threshold by any reasonable amount doesn't change its verdicts. The 3 types it gets wrong aren't near misses either. It gets them wrong with full confidence.

### Does the model know when it's wrong?

In the last post I thought the local model could handle most alerts and hand off to Gemini only when it was unsure. For that to work, the model has to be less confident when it's wrong.

First I checked whether the probabilities the model gives can be trusted. Of the answers where it says 0.9, about nine in ten should actually be right. The model before training was close to that, but the trained versions were 4 to 8 times more confident than they should have been. You can fix that gap by scaling all the probabilities down at once. But since that lowers every probability the same way, the order from high to low stays the same, and not a single verdict changes.

So I measured whether confidence alone can pick out the wrong answers. This uses the same AUC as before, applied this time to right versus wrong answers.

| Version | Picking out wrong answers (AUC) |
|---|---|
| Ratio training | 0.850 |
| Contrast pair training | 0.678 |

At 0.678, contrast pair training is close to guessing, because it is as confident when it's wrong as when it's right. As we saw above, it was confident on the 3 types it got wrong too, so this was expected. That means sending only the low-confidence answers to Gemini won't work with this model. The ratio training version, on the other hand, is at 0.850. It is clearly less confident when it's wrong, so handing off only the low-confidence answers filters out wrong answers fairly well. Its accuracy is lower than contrast pair training, but it's the one that knows when it's wrong.

### Would combining them help?

If handing low-confidence answers to Gemini doesn't work, another option is to average the probabilities from several versions and judge by the average. I had already extracted all the probabilities, so no new training was needed, and I computed all twelve possible combinations.

| Combination | AUC | Accuracy at best threshold |
|---|---|---|
| Contrast pair training alone | 0.933 | 29/33 |
| + time contrast pairs | 0.967 | 30/33 |
| + DPO | 0.974 | **31/33** |
| + time contrast pairs + DPO | 0.974 | **31/33** |

Every combination beats contrast pair training on its own. Time contrast pairs and DPO, which had lower AUC alone, helped when combined. My guess is that each version gets slightly different scenarios wrong, so one version covers for another's mistakes.

But here too the range dipped below zero, so I couldn't say the combination was really better, and I didn't use it.

At this point it looked like the first training run really did make the model better, but most of what I tried after that only changed how often it said there was evidence. Whatever I measured, things seemed to improve, but with 33 scenarios none of the results were ever certain. So I decided to check whether the problem was in how I was evaluating rather than in the model.

## Is it the evaluation?

### Can 33 scenarios even show the difference?

Next I wanted to vary model size and training ratio together. Three ratios each for 0.5B, 1.5B, and 3B means nine training runs, which takes a whole night.

This time I did the math before running anything. When you compare two versions on 33 scenarios, some difference shows up by chance even when there is no real difference. Anything smaller than that can't be told apart from noise, even if you measure it. Using the same method I used for the ranges above, I computed it for the reward score, and that threshold came out to about 0.115.

| Comparison | Actual reward difference | Smallest difference 33 scenarios can detect |
|---|---|---|
| Before vs after training | +0.218 | 0.125 |
| 70:30 to 59:41 | +0.079 | 0.136 |
| 70:30 to 79:21 | +0.012 | 0.126 |

However I changed the ratio, the reward moved by 0.079 at most, short of 0.115. So I didn't run the training.

### Does training help the same way at larger sizes?

Instead, I cut the experiment down. I gave up on comparing three ratios at each size and only measured before and after training for each size. For 1.5B the before/after difference was 0.218, larger than the minimum detectable difference, so this comparison gives results I can trust. It also cut training from nine runs to six.

| Size | Reward before training | Reward after training | Difference |
|---|---|---|---|
| 0.5B | 0.021 | 0.894 | +0.873 |
| 1.5B | 0.570 | 0.906 | +0.336 |
| 3B | 0.667 | 0.985 | +0.318 |

1.5B and 3B gained about the same amount from training. So training works about equally well across model sizes.

Before training, 0.5B couldn't even output its answer as JSON. Its +0.873 is closer to teaching it how to answer for the first time than to it getting better, so I left it out of the comparison.

### Should I switch to 3B?

After training, 3B reaches a reward of 0.985, the same as Gemini. I wondered if I should just switch to 3B, but the final 1.5B is at 0.955, only 0.030 behind. The smallest difference 33 scenarios can detect was 0.115, so as things stand I can't tell them apart.

Adding scenarios shrinks the minimum detectable difference. But you need 4 times as many scenarios to cut it in half, so the number of scenarios you need grows with the square of how much you want to shrink it. Going from 0.115 down to 0.030 means shrinking it by about 3.8x, so you need about 3.8 squared, roughly 14.5 times as many scenarios.

| What I need to decide | Actual reward difference | Scenarios needed |
|---|---|---|
| Which of the top two versions is better | +0.030 | 478 |
| Whether the final version differs from Gemini | +0.030 | 477 |
| Which ratio is better | +0.079 | 99 |

478 is more than I can build. Just making the current 33, I wrote a generator, attached five validators, and reviewed every one by eye. And if I can't even confirm a difference, there's no reason to put a model twice as large on a free-tier 4-core server. At the end of the last post I wrote that I'd probably need a bigger model to handle harder tasks, but at least with this eval set, I couldn't confirm that a bigger model gains anything.

### Can I trust the reward?

All the calculations above used the reward. But in the last post, the comparison with Gemini was the grader's total score, 28 to 30. So I checked whether the two measure the same thing.

For the 33 scenarios on the final version, I put the reward and the grader's pass/fail side by side. The 27 the grader passed averaged a reward of 1.000, and the 6 it failed averaged 0.750. So the two do move together to some extent. The grader failed all 3 scenarios where the reward was docked, but it also failed 3 of the 30 where the reward was perfect. The reasons were:

- The cause hypothesis didn't specifically point to the 'laddergame stream' that the criteria asked for
- It named one symptom as the root cause
- It made up a 'Redis stream error' in the remediation that wasn't in the logs

The first two are about whether it identified the cause correctly, and the reward doesn't look at that.

The last one was the grader's mistake. The Redis stream error the bot mentioned really was on the second line of the logs. When I had the grader score the same answer ten times, it judged it as made up three times. That one case is also why the last post's total was 28 but I counted 27 here.

So when the reward is docked, the grader also fails it, but a perfect reward doesn't mean the grader will pass it.

The bigger problem is that 30 of the final version's 33 rewards are perfect and only 3 are 0.5. The reward effectively separates only 3 scenarios, and the other 30 all get the same score. Part of why the math said 478 scenarios was that the difference is small, but part of it was that the reward only separates 3 scenarios. I also didn't check whether changing the scoring weights would change the conclusion, and I didn't run this calculation on the grader's total score at all.

### Can the metric be made more sensitive?

If I can't add scenarios, the remaining option is a score that separates the same 33 better. The current reward gives full marks even when the answer makes up a class name that doesn't exist, so I tried adding a rule that penalizes those answers.

I didn't want it to dock correct answers, so I first ran it on 78 known-good answers and decided not to use it if it flagged even one. It flagged 0. The problem was that when I ran it on 166 real model answers, it didn't catch anything new either. When the current model is wrong, it's because it points to the wrong cause using names that do exist. Catching that requires understanding the content, which means calling the grader after all.

So with 33 scenarios and the current reward, I couldn't compare the top versions, and there was no easy way to add more scenarios or a better score. I changed the purpose of adding scenarios from making comparisons more precise to covering alerts that don't have any scenarios yet.

## Is it the input to the bot?

### Will filling in missing alerts help?

Of the 29 alert rules defined in production, 16 have scenarios in the eval set and 13 have none at all. If I grow the set to 70 at the current proportions, only the `AppErrorLogSpike` scenarios grow along with it, and I just end up with more of the same.

From the 13 types without scenarios, I made 20 scenarios for 4 alerts that come from the app, and only 4 of them passed validation. They didn't fail because I built them wrong.

### Does the bot see all the logs?

When the bot gets an alert, it pulls logs from around that time and gives them to the model, and along the way it filters the logs twice.

```text
All logs stored in Loki
   │
   ├─ Only application logs with an environment label   ← infra container logs excluded
   │
   ├─ Of those, only lines containing ERROR             ← WARN and below excluded
   │
   ▼
What the model sees
```

Both filters have a reason. Including infra logs would be far too much volume, and including WARN would bring in hundreds of lines even on a normal day. The problem is that for some alerts, these filters mean the evidence never reaches the model at all. For example, the evidence for a disk-full alert isn't in the app logs but on the node exporter side, which collects server metrics.

### How many alerts can the bot not see?

For each of the 29 alerts, I counted whether the bot can see the logs that show the cause. If there was a positive scenario that passed validation, I counted it as visible. If not, I followed the metric that the alert watches, found the related logs in the team repo, and checked their log level.

| Result | Count | Reason |
| -------------------- | -------- | ------------------------- |
| Bot can see the cause | 8 (28%) | A positive scenario passed validation |
| Can't see: cause is in infra logs | 9 (31%) | Node, exporter, and agent logs |
| Can't see: cause is only in WARN logs | 2 (7%) | IP blocking logs are all `log.warn` |
| Can't see: nothing logs the cause | 1 (3%) | There's a metric but no log |
| Unknown | 9 (31%) | I didn't break these down by case |

At least 12 types, 41% of the total, are ones where the bot can't find evidence. No matter how good I make the model, that won't change. Checking the 9 unknowns would mean deliberately triggering alerts on the production server, so I didn't. The real share could be higher than 41%, up to 72%.

The part that confused me while counting was that what matters is whether the failure that caused the alert shows up in the logs, not whether the alert itself does. `CircuitBreakerOpen` doesn't log that the circuit breaker opened, but the failures that made it open are logged at ERROR. If I had counted by whether the alert itself is logged, I would have wrongly marked it as not visible.

IP blocking is the opposite.

```java
log.warn("악성 경로 접근 감지 → IP 즉시 차단: ip={} uri={}", ip, uri);
log.warn("차단된 IP 접근 시도: ip={} uri={}", ip, uri);
```

There isn't a single `log.error`, and since the blocking is triggered by outside scanners, there's no app error behind it either. In the last post I gave an example of an IP blocking alert that came with card game error logs attached, and this is that case. The only thing the bot could see was those unrelated logs.

## Fixing the input instead of the model

This work started from the problem that the bot makes up causes without evidence, and I worked on the model to fix it.

But after counting all 29 types, that problem statement turned out to be only partly right. For some alerts, the bot wasn't making things up; that was all it could see.

So I decided to stop working on the model here and looked at which logs to show the bot: pulling in logs other than ERROR, adding labels to infra container logs, and adding logs in places that only have metrics.

Showing more logs also brings in more unrelated logs, though, so false positives could go back up. Before pushing for the change, I plan to rerun the same 33 scenarios with the wider logs and first measure how much false positives increase, and whether the bot actually becomes able to see the cause for the 12 types it couldn't see before.

## Wrapping up

I already knew 33 scenarios might be too few, and sure enough they were. I built and reviewed each one by hand, so while making them it felt like a lot, but when I actually compared versions there was almost nothing I could say for sure had improved. It reminded me again that checking whether you can trust a score matters as much as raising it.

In the last post I wrote that I'd probably need a bigger model for harder tasks, and this time my thinking changed a bit. 3B scored the same as Gemini, but I had no way to confirm the difference, and there were many alerts where the bot couldn't see the cause in the first place. I think checking what the model is looking at should come before making it bigger.

I'm also glad I did the math before running the experiment. If I had run the overnight training, I probably would have gotten results that looked plausible, but I don't think I could have trusted them.

Finally, I started this thinking it was an ML problem, and the work left at the end is keeping only the logs that mean something. That suddenly reminded me of when I first wrote ZZOL by hand. Back then we would argue for hours over why a small design choice or a single log line needed to be there, and I don't think I put that much weight on each line of code anymore.

In the next post I'll actually deploy this model to the server.
