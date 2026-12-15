---
title: "Putting our own model on ZzolBot: serving an LLM on a server with no GPU"
date: 2026-10-09 04:23:52
updated: 2026-10-13 22:47:22
publish: true
tags:
  - ZZOL
  - LLM
  - ZZOLBot
  - quantization
  - llama-cpp
series: ZZOL Dev Log
---

By the [[zzolbot_measurement_limits|last post]], the work on the model itself was more or less done. Up to then the model only lived on my laptop, and in production ZzolBot was still calling the Gemini API. This post covers taking that tuned model, putting it on an ARM server, and attaching it next to the production bot.

## Can't I just deploy it?

There were three things to check before moving it. First, converting a training output that only runs on a Mac into something a server can run could break it in ways that aren't obvious. Second, the server is on a free tier and doesn't have much room, so I had to see how small the model could get. Last, I had to decide how to attach it to the bot that was already running.

Swapping the new model straight into a bot that was working fine felt risky. Across the 33 scenarios, a 2-point gap from Gemini was within the range where you can't tell them apart, and on real alerts it could be worse. So I decided to call both, post only Gemini's answer to Slack, and just log the local model's answer. Running a new model next to the existing one and only comparing them like this is called a shadow setup.

## Did it move over correctly?

### Is the model the same after merging the adapter?

A model produces its answers from the numbers inside it. These numbers are called weights, and a 1.5B model has 1.5 billion of them. File size depends on how many bits you use to store each weight. Storing them in 16 bits is accurate but large, and cutting them to 4 bits makes the file small at the cost of blurring the values a little. Reducing the number of bits like this is called quantization.

During training I didn't retrain the whole model. I left the original model as it was, attached a small file to it, and trained only that file. This file is called an adapter, and the original model it sits on is called the base. So the output of training is a single 20MB adapter file.

On the laptop I trained and scored with MLX, a Mac-only framework, and on the server I use an inference engine called llama. Inference means putting a question into a trained model and getting an answer back. If you run `llama-server`, which ships with llama, as a container, the backend can send questions and get answers over HTTP.

The server has no GPU, so I picked llama, which is built for running on CPUs. There are of course engines that batch many requests together on a GPU, but there are only about ten alerts a day, so there is almost nothing to batch. Another big factor was that llama can constrain the output format with a grammar, which meant the constrained decoding from the previous post could carry over as is.

llama takes a single file in a format called GGUF. Along with the weights, this file holds the rules for splitting text into tokens and the format for feeding a question into the model, so I first merged the base and the adapter into one GGUF. The adapter was trained on top of a base reduced to 4 bits. At 4 bits each weight can only be stored as one of 16 values, so the small values the adapter adds mostly disappear when they get rounded. That meant I had to merge at 16 bits. But instead of expanding the 4-bit base used in training back to 16 bits, I downloaded the original 16-bit base separately and used that, so the base changed.

When merging, the adapter is multiplied by a ratio set at training time and then added. If that ratio is wrong, the answers still look fine and only the score drops a little, so it is easy to blame quantization instead. To check, I fed the same 3 questions to the model before and after merging and compared the scores it gave each candidate when picking the first token. They differed only by about the error you get from saving the file, and the top candidate was the same in every case. Since I only looked at the first token, though, this doesn't catch differences that slowly grow as the model writes a longer answer.

Also, all this comparison tells you is that the merged file is the same as the adapter on top of the 16-bit base. The 4-bit and 16-bit bases were different files from the start, so even with the same adapter on top, the answers differ.

|                      | Reward    | Citation    | False positives   |
| -------------------- | ----- | ----- | ---- |
| 4-bit base + adapter (previous post) | 0.906 | 9/15  | 1/18 |
| 16-bit base + adapter       | 0.903 | 13/15 | 4/18 |

The reward is about the same, but the model said "there is evidence" more often, so false positives went from 1/18 to 4/18. To undo this, I can expand the 4-bit base used in training to 16 bits and merge on top of that again.

### Will a different engine give the same answers?

MLX and llama are different programs, so there is no guarantee they do the same computation. If the two programs answer differently, then when I shrink the model I can't tell whether a difference comes from quantization or from the program, so I checked this before comparing sizes. I ran the 33 scenarios on both and compared the answers, and 2 scenarios differed. In both of them, at the point where the answers split, the two candidates had exactly the same score. The difference came from each program picking a different candidate when the scores tie.

## How small can it get?

### How far can I shrink it?

The fewer bits a weight is stored in, the smaller the file, but the values blur, so a weight that was 1.2345 becomes 1.23. Small errors across 1.5 billion weights can add up and change the answer, so I made three sizes and measured how much they differed on the 33 scenarios.

| | Per weight | File size |
|---|---|---|
| 16-bit (bf16) | 16 bits | 3.09GB |
| 8-bit (Q8_0) | 8 bits | 1.5GB |
| 4-bit (Q4_K_M) | 4 bits | 940MB |

| | Reward | Citation | False positives |
|---|---|---|---|
| bf16 | 0.885 | 12/15 | 5/18 |
| Q8_0 | 0.885 | 12/15 | 5/18 |
| Q4_K_M | 0.858 | 8/15 | 2/18 |

Q8_0 gave the same answers as bf16 on all 33 scenarios. The averages matched and so did the answer for each scenario, so halving the size cost nothing. Q4 changed on 8 scenarios, and the 3 that got better were all scenarios whose correct answer was "no evidence". The model said "there is evidence" less often across the board, so false positives dropped to 2/18 and citation fell to 8/15. Up to this point, Q8_0 was the obvious pick.

### Does constrained decoding change things?

But when I actually deploy it, constrained decoding is on, unlike in the table above. It restricts the model so that when it cites logs as evidence, it can only pick lines that actually exist in the log or an empty string. This is how I raised the citation pass rate in the previous post. In llama this constraint is written as a grammar called GBNF. At every token while the model writes its answer, candidates that would break the grammar when appended to the text so far are removed, and the model picks the highest-scoring candidate among the rest. If you list the actual log lines as the strings allowed in the citation field, the model can't write anything else there.

|             | Reward    | Citation    | False positives   |
| ----------- | ----- | ----- | ---- |
| Q8_0 no constraint   | 0.885 | 12/15 | 5/18 |
| Q8_0 constrained   | 0.909 | 14/15 | 5/18 |
| Q4_K_M no constraint | 0.858 | 8/15  | 2/18 |
| Q4_K_M constrained | 0.924 | 12/15 | 2/18 |

With the constraint on, Q4 overtook Q8. Q4 had few false positives to begin with but often made mistakes copying log lines, and the constraint blocked those mistakes. Still, the difference between the two can swing anywhere from -0.044 to +0.070, so I can't say Q4 is better, only that the gap between them went away. That removed my reason for picking Q8 ("Q4 leans toward 'no evidence'"), which left size and speed as the criteria, and on size the 940MB Q4 had the edge.

In the previous post, adding the constraint increased false positives, so I had written down in advance that they would go up this time too. They didn't change for either model. Back then, a model that cited sloppily had been getting caught by citation checks, and once the constraint made its citations exact, its unsupported claims passed straight through as well. When I counted, this model had zero false positives that were being caught by citation checks in the first place. It rarely insists on things to begin with, so the constraint only made its citations exact. All the numbers so far are quality measured on the Mac. Speed had to be measured separately on the server I would actually deploy to.

## How fast is it on the server?

### Is Q4 faster?

The target is a free-tier ARM server with a different CPU type from the Mac and no GPU. Before measuring, I expected Q4 to be faster. When you run a model on a CPU, reading weights from memory is known to be more of a bottleneck than computation, so I assumed 940MB had to beat 1.5GB. I measured the time to process one alert from start to finish, in seconds, while increasing the number of log lines.

| | 2 lines | 4 lines | 9 lines | 10 lines | Memory |
|---|---|---|---|---|---|
| Q4 2 cores | 60.8 | 86.1 | 134.8 | 138.8 | 1.94GiB |
| Q8 2 cores | 51.5 | 66.5 | 118.2 | 121.0 | 2.22GiB |
| Q4 4 cores | 30.8 | 42.2 | 68.2 | 69.9 | 1.33GiB |
| Q8 4 cores | 24.8 | 33.3 | 58.9 | 59.7 | 1.93GiB |

Contrary to what I expected, Q8_0 was faster regardless of core count. Processing an alert has two phases, reading the prompt and writing the answer, and different things set the speed of each. When writing the answer, every token requires reading all the weights, so Q4 with its smaller file was faster, as expected. When reading the prompt, though, many tokens are computed together, so the amount of computation sets the speed. This server's CPU can compute directly on 8-bit numbers, so Q8 is computed directly, while Q4 has to be converted once before computing.

|         | What sets the speed        | Q4            | Q8            |
| ------- | ---------------- | ------------- | ------------- |
| Reading the prompt | Amount of computation              | 30-33 tok/s   | 45-52 tok/s   |
| Generating the answer    | Speed of reading weights from memory | 7.2-8.6 tok/s | 6.7-7.7 tok/s |

tok/s is the number of tokens processed per second. For alert analysis the prompt is 1,188 to 2,574 tokens and the answer is 207 to 432 tokens, so there is about five times more to read than to write. Q8, which is faster at reading, came out ahead in total time as well, and in the end I went back to Q8_0.

| Criterion | Result |
|---|---|
| Quality, no constraint | Same as bf16 on all 33 scenarios |
| Quality, constrained | Indistinguishable from Q4 |
| Speed | 13-20% faster than Q4 |
| Memory | 2.2GiB |

### How many cores and threads?

4 cores is faster, but I went with 2. It's a shadow setup, so nobody is waiting on these answers and slow is fine, and capping it at 2 cores always leaves 2 cores for the production service.

But even though I gave the container only 2 cores, the server log showed `n_threads = 4`. llama starts threads based on the core count of the whole server, not the number of cores given to the container. Only 2 cores were usable but there were 4 threads, so I set the thread count to 2 as well and measured again.

| | 4 threads | 2 threads | Difference |
|---|---|---|---|
| 10 log lines (2,574-token prompt) | 119.0s | 95.7s | -20% |
| 2 log lines (1,189 tokens) | 51.5s | 42.7s | -17% |
| Generation speed | 6.9 tok/s | 9.6 tok/s | +39% |
| Prompt processing speed | 45.2 tok/s | 46.1 tok/s | About the same |

The only thing that got faster from cutting threads was answer generation. To produce one token, a model goes through dozens of computation steps in order. llama splits each step's computation across all its threads, runs them at the same time, and moves to the next step only after every thread finishes. With only 2 cores, 2 of the 4 threads are always waiting for a core to free up. When reading the prompt, each step has a lot of computation, so this waiting gets buried. When generating the answer, it computes one token at a time, so at each step the waiting takes longer than the computation.

Fixing the thread count also changed the earlier numbers that were measured with 4 threads. The 2-core rows in the speed table are actually about 20% faster, and the timeout I had set from those numbers now has slack. The default read timeout is 120 seconds, and the longest scenario measured with 4 threads took 121 seconds, so I had raised it to 240 seconds to keep long alerts from getting cut off. Those alerts have the most log lines attached, which makes them the best ones for comparing the two models.

### How did I attach it?

```
Alert arrives
   │
   ├─ Call Gemini ─────────→ save answer, post to Slack
   │
   └─ Call local model ────→ log only
```

I didn't touch the calling code. The bot takes its analyzer through the `AnomalyAnalyzer` interface, so I wrote one more implementation of that interface, `ShadowAnomalyAnalyzer`, and made it the default. This analyzer calls the existing Gemini analyzer as before and returns its answer, and it also sends the same input to the local model on another thread and only logs the result. If shadow is turned off in the config, this analyzer is never created, so everything behaves exactly as before.

To compare the two models, they need the same prompt and the same citation checks, but the code that built the prompt and the citation check code lived only inside the Gemini analyzer. So I pulled both out of the analyzer so the two models could share them.

## Closing thoughts

Getting the model onto a server needed as much checking as the tuning did. When it scored 85% on my laptop I thought I was almost done, but the numbers shifted a little at every step: converting the format, shrinking the size, and attaching it to the server. Even if I compare things quickly on the laptop, I think the final score should be measured by running the actual file I'll deploy on the server that will serve it.

It was more usable without a GPU than I expected. With a 1.5B model, even 2 CPU cores on a free-tier server process one alert in about 2 minutes, which can handle a few hundred alerts a day. With Gemini, I had capped alert analysis at 10 a day because of the free quota, and now I'm free of that.

Last, I haven't yet dealt with alerts arriving in bursts. How many to run at once, how long a queue to keep, whether to drop or wait when it overflows, whether to retry on failure, and how to monitor the model server are all still undecided while it runs in production. Right now it's a shadow, so missing one only means one less log line, but before posting the local model's answers to Slack I think I'll need to settle these first.
