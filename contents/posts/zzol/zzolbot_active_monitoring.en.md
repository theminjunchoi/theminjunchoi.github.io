---
title: "Building proactive monitoring for ZzolBot: using an LLM within limits"
date: 2026-06-22 14:30:00
updated: 2026-10-06 23:29:55
publish: true
tags:
  - ZZOL
  - LLM
  - ZZOLBot
  - monitoring
  - alertmanager
series: ZZOL Dev Log
---
When someone posts a single line like "Room A4BX is frozen," [[zzolbot]] runs its tools on its own and diagnoses the problem. That made operational diagnosis a lot easier, but looked at from the other side, it also meant the bot does nothing unless that line gets posted.

A ZzolBot that only moves when asked only speaks up after a person has noticed something is wrong. If the outbox is piling up at 3 a.m. and nobody asks, the bot doesn't even know it's happening.

A lot more companies have been bringing LLMs into their services lately. I got interested too and have been trying to use LLMs well, and along the way the one thing I've come to care about most is **getting accurate results out of a limited budget.** This proactive monitoring work is a record of applying that concern to operational alerts.

## The limit of a diagnostic bot: it only moves when asked

[[zzolbot]] and [[zzolbot_eval_harness]] shared one assumption: **a person has to ask the bot.** Only after an operator notices "something seems off" does the bot run its tools and diagnose.

The problem is that failures don't wait for a person to notice. When event processing falls behind and the consumer queue fills up, or outbox entries fall into DEAD_LETTER, nobody finds out until much later unless someone is watching the dashboard. I had handed diagnosis over to the LLM, but deciding when to diagnose was still up to a person.

To make the bot detect things first, something has to run continuously in place of the person's question. And here a second constraint comes in. Using an LLM means getting usable results out of a limited token budget. Neither tokens nor call quotas are unlimited, so unlike diagnosis that only ran when a person called it, calling the LLM on every pass of a job that runs all the time would drain the budget quickly. The hard part of proactive monitoring was deciding where to spend a limited budget, more than the detection itself.

So the goal came down to two things.

> **Detect problems before a person notices them, while calling the LLM only when it's really needed, and as little as possible.**

## Why not just hand everything to the LLM?

The starting point is the alerting that's already in place. Prometheus and Alertmanager detect anomalies with rules like "alert if there are more than N 5xx errors" and send them to Slack. That's cheap and fast, but it only gives you a number with no context. When you get an alert that says "60 5xx errors," a person still has to dig in from scratch to find out why it happened and what to do. **That missing context is the gap I wanted the LLM to fill.**

So how do you attach that context? I considered three options.

**Option 1: have the LLM analyze all the signals every cycle.** Periodically gather logs, metrics, and queue state and ask the LLM "anything weird here?" It looks the smartest, but it calls the LLM constantly, even when everything is normal. 99% of operational signals are normal, and if you burn budget every time just to confirm that, there's nothing left when something actually goes wrong, and you run into free tier limits and quotas quickly. I didn't adopt it.

**Option 2: have ZzolBot check the signals itself on a schedule.** A cron job every 4 hours collects logs, metrics, and queues directly, judges them against thresholds, and calls the LLM only if something is off. That also meets the goal of zero LLM calls in normal times. But two things bothered me. That threshold check is something Prometheus and Loki rules already do, so detection would be duplicated in two places, and with a 4-hour cycle, anything that breaks in between gets caught much later. On top of that, if the check holds a thread of the shared scheduler, other periodic jobs get pushed back too. Rather than build yet another detector, it made more sense to leave detection to the engine that already does it well.

**Option 3: leave detection to the existing alerting engine, and add only an LLM explanation to the alerts that come in.** This is the one I went with.

The main thing I realized was this: **the value the LLM adds is in explaining an alert, and detection is already handled.** Prometheus and Loki rules plus Alertmanager are already good at finding anomalies. What's missing is the context of "so why did it happen and what should I do," and that's where the LLM fits. So instead of building detection inside the app, I decided to take the alerts Alertmanager detects and sends, and analyze them with the LLM. With that:

- In normal times (no anomalies), there are **0 LLM calls**, so the cost is 0.
- The LLM is attached only at the moment an anomaly is detected, and **puts context around the numbers.**

By splitting detection from explanation, I get both the smarts of running the LLM every cycle and the low cost of threshold alerts.

## How I built it

The structure fits in one sentence: **Alertmanager detects an anomaly and sends an alert, and ZzolBot receives it, analyzes it with the LLM, and posts the result to Slack.**

```text
Prometheus/Loki rules → Alertmanager (grouping, inhibition, silence) → webhook → ZzolBot analysis (LLM + log samples) → Slack
```

Detection is gathered into a single engine. ZZOL already detects anomalies with Prometheus rules (5xx, Redis queues), Loki ruler rules (ERROR/WARN logs), and the outbox DEAD_LETTER metric. When one of these signals crosses its threshold, Alertmanager sends an alert, and the firing alerts are mirrored to the ZzolBot webhook.

### LLM analysis and suggested actions only on anomalies

This is the flow for analyzing one incoming alert. I used an early return so that analysis is skipped when there's no budget.

```java
public void enrich(FiringAlert alert) {
    if (recentlyEnriched(alert.fingerprint(), now)) {
        return;                                              // don't analyze the same anomaly twice
    }
    final MonitorRunEntity run = monitorRunRepository.save(  // always keep a record of the alert
            MonitorRunEntity.of(now, severity, alert.fingerprint(), toJson(alertContext(alert))));

    final MonitorAnalysis analysis = analyze(alert, now);
    run.attachAnalysis(analysis.summary(), toJson(analysis.suggestedActions()));
    notifier.notifyAnomaly(alert, analysis);                 // Slack
}

private MonitorAnalysis analyze(FiringAlert alert, Instant now) {
    if (!llmCallBudget.tryAcquire()) {
        return MonitorAnalysis.budgetExhausted();            // daily budget used up, skip the LLM
    }
    final List<String> logs = lokiLogClient.tailErrors(now, properties.window(), LOG_SAMPLE_LIMIT);
    return safeAnalyze(alert, logs);                         // LLM summary, root cause, actions
}
```

The LLM gets the alert labels and a sample of ERROR logs, and returns a **summary, a root cause hypothesis, and suggested actions** as JSON. I made sure the actions **stay suggestions**, though. I didn't add any automatic execution where the bot restarts something or empties a queue on its own. In operations, an automatic action that guesses wrong can make an outage worse, and what I need right now is to help a person make the call faster. Taking the person out of the loop isn't the goal.

### Two guards on cost: no duplicate analysis, and a daily budget

Because it's event-driven, LLM calls can spike all at once when alerts pile up. I put two limits on that.

First, **no duplicate analysis per fingerprint.** The same fingerprint isn't analyzed again within a set window (4 hours by default). An ongoing outage doesn't get sent through the LLM again on every re-notification, and webhook retries and flapping get absorbed as well.

Second, **a hard daily cap on LLM calls.** A per-day counter is kept with Redis atomic INCR (one key per date, reset automatically by a TTL), and once it goes over the cap (10 calls by default), LLM analysis is skipped for the rest of the day. Even with the budget used up, the deterministic alert still goes out, but it states that "LLM analysis was skipped because the budget is used up," so the bot says what it didn't do instead of quietly stopping.

### Internal only: Bearer token and network isolation

If this webhook were open to the outside, anyone could inject fake alerts to burn the LLM budget or push false alerts. I blocked that in two layers. It can only be reached through an internal-only nginx listener (public paths return 404), and on top of that, Spring Security checks `/internal/**` once more with a Bearer token. If no token is configured, every request is rejected (secure by default).

Drawn out in full, it looks like this.

```mermaid
flowchart TD
    Rules[Prometheus/Loki rules] --> AM[Alertmanager<br/>grouping, inhibition, silence]
    AM -->|firing webhook| Cool{Analyzed recently?}
    Cool -->|yes| Skip[Skip]
    Cool -->|no| Save[(Save alert record)]
    Save --> Budget{Daily LLM budget left?}
    Budget -->|used up| Notify1[Deterministic alert only to Slack]
    Budget -->|available| LLM[LLM analysis<br/>summary, root cause, suggested actions]
    LLM --> Notify2[Slack alert + save suggestions]
```

The only path to the LLM box goes through three gates: **"anomaly + allowed to re-analyze + budget left."** In normal times there are no alerts, so the LLM stays asleep.

## How it's used in practice

I added a monitoring tab to the admin dashboard (read-only). While the tab is open, new alerts show up automatically through polling.

![[zzolbot-monitor-empty.png]]
In normal times there are no alerts, so the history is empty. The LLM is asleep and the cost is 0.

![[zzolbot-monitor-list.png]]
When an anomaly is detected, it's added as a row. The time, severity, fingerprint (which identifies the same anomaly), and summary are visible at a glance. ZzolBot doesn't assign severity. It follows the label the alert rule attached: `severity=critical` becomes CRITICAL, and anything else is WARNING.

![[zzolbot-monitor-critical.png]]
Expanding a CRITICAL row shows that alert's labels (alertname, job, instance) and the summary, root cause, and suggested actions from the LLM. The LLM flags a 5xx rate far over the threshold as "a serious problem with the service," and suggests steps in order, from analyzing the cause to checking dependencies to rolling back if needed.

![[zzolbot-monitor-warning.png]]
This is the same screen expanded on a WARNING alert. It summarizes an ERROR log spike in a plainer tone and points out what to check. On the receiving end, instead of "60 5xx errors," you get one piece that says why it happened and what to check, in a tone that matches the severity.

## What I took away

What I thought about most while building this was **where to stop handing things to the LLM**, more than how to use the LLM cleverly. Prometheus and Loki rules and Alertmanager were already good at finding where things go wrong. Building another detector inside the app would mean doing the same job in two places, so I left detection to that engine and kept the LLM only for explaining things after they're found.

That boundary also turned out to be a cost safeguard. While running the [[zzolbot_eval_harness|eval harness]], I once hit Gemini's free tier limit (20 requests a day). LLM calls were a very concrete cost: run out, and things stop working that same day. That's why the premise of this design, that the LLM is never called when there are no anomaly alerts, felt so real to me.

Looking back, the three things I've added to ZzolBot point in one direction. In the intro post it was "what an ops bot needs is safe boundaries more than a better model," and in the eval harness post it was "to trust it, you have to be able to measure it." Proactive monitoring adds one more line: **when to wake the LLM and where to put it mattered more than how smart the LLM is.** What made this feature usable was less the LLM itself than the pieces around it that make it work accurately within its limits.
