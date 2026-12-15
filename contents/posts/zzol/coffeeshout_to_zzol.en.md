---
title: "From Coffeebbang to ZZOL: the service our users showed us"
date: 2025-11-19 15:24:41
updated: 2026-03-02 16:30:11
publish: true
tags:
  - ZZOL
  - Woowa Tech Course
  - Planning
series: ZZOL Dev Log
---
On our Woowa Tech Course (a Korean software bootcamp) project, we completely reworked the service plan. Coffeebbang (CoffeeShout), originally a "coffee bet" service, became ZZOL, "a game-based drawing service that even people with terrible luck can enjoy." This post records why we changed it and what we changed.

## The original plan: Coffeebbang (CoffeeShout)

Coffeebbang started from a simple situation: "Who's buying coffee after lunch?" Most office workers run into this about once a day, and it usually gets settled with rock paper scissors. The idea behind the plan was to make that a bit more fun.

The core feature was a roulette system based on mini-games. Participants play a mini-game, the roulette weights are adjusted based on the results, and the one who pays is drawn with those probabilities. If you do well in the game, your chance of being picked goes down, so "skill" can play a part as well as "luck."

The persona was centered on coffee too. Our main target was "an office worker who lives on Americanos every day," and the service was named CoffeeShout (Coffeebbang) to begin with. The project theme was "a Coffeebbang war that even people with terrible luck can enjoy."

## The actual usage pattern our users showed us

After launch, as we collected user feedback, we started seeing a pattern we hadn't expected.

Users weren't using it only for coffee bets. They used it to pick a lunch menu, to decide who on the team takes an errand, and even to pick who gets the penalty at a drinking party. "Coffee" was the context we had assumed; for users it was just "a tool for deciding who gets picked."

At that point we saw two problems.

First, **the service name was limiting how people used it.** The name "Coffeebbang" feels awkward to use for anything other than a coffee bet. At a drinking party, saying "let's settle it with Coffeebbang" doesn't fit. A name is the identity of a service, and that identity was narrower than the way users actually used it.

Second, **the feature details had constraints we didn't need.** The original plan had a "menu selection" step, where participants pick the drink they want after joining a room. That makes sense for a coffee bet, but for a general-purpose drawing service it was an unnecessary step that made the flow more complicated.

## How we decided what to change

Changing the plan is expensive. Some features were already built, and there was a direction the team had already agreed on. So we judged "Should we change it?" and "How far should we change it?" as two separate questions.

### Should we change it?

This one was clear. If users actually use the service differently from what the plan intended, the plan should adapt to the users. We could claim "this is a coffee bet service" all we wanted, but if users are using it for drinking party penalties, that's the reality.

Users were doing fine with the core flow itself, "mini-game → weight adjustment → roulette draw." The problem was that the context wrapped around this feature ("coffee") didn't match how it was actually used. Since we were changing the shell and keeping the core, we judged that the benefit was worth the cost.

### How far should we change it?

We split the scope of the change into three parts.

First, the service identity: the name, theme, description, and other parts that define what the service is. We changed it from "a coffee bet service" to "a game-based drawing service." The name went from Coffeebbang (CoffeeShout) to ZZOL (from Korean slang for getting nervous). The tagline, "Ready to get nervous?", captures the tension of being drawn, so it works in any context, whether it's coffee, a drinking party, or a penalty.

Second, the user flow. We removed the old "menu selection" step. Instead, we made joining a room easier. On top of invite codes, we added QR codes and invite links so people can join in one click. We thought lowering the barrier to entry mattered more for a drawing service.

Third, the persona. We widened the base assumption from "an office worker addicted to coffee" to "a user who often makes bets within their team." We also changed the persona's need from "wants free coffee" to "wants a fun way to decide who gets picked." With coffee out of the picture, the usage scenarios naturally broadened.

## Before vs after

```
+-------------------------------------------------------------------+
|               CoffeeShout vs ZZOL                                 |
+-------------------------------------------------------------------+
|                                                                   |
|  Aspect           CoffeeShout           ZZOL                      |
|  -----------------------------------------------------------------|
|                                                                   |
|  Scope            Coffee bet only       Any kind of bet           |
|                                                                   |
|  Core flow        Join -> Menu select   Join -> Mini game         |
|                   -> Mini game          -> Roulette               |
|                   -> Roulette                                     |
|                                                                   |
|  Entry method     Invite code only      Invite code + QR code     |
|                                         + Invite link             |
|                                                                   |
|  Persona need     "Free coffee"         "Fun and fair drawing"    |
|                                                                   |
|  Pain point       "Boring same game"    "Same person always       |
|                                          gets picked"             |
|                                                                   |
+-------------------------------------------------------------------+
```

## What we didn't change

I also want to be clear about what we kept.

The **mini-game → weight adjustment → roulette draw** flow is the same as before. It's the core of the service and the part users actually enjoy. What we changed was the context around this flow, and the flow itself stayed as it was.

We didn't change the tech stack either. The infrastructure, including Redis-based session management, real-time communication over WebSocket, and QR code storage in Oracle Object Storage, stayed as it was. We kept the scope under control so the planning change wouldn't create technical debt.

## Looking back

What I felt while changing the plan is that users' usage patterns are more honest than a planning document. Even if we define it as "a coffee bet service," users will use it in whatever way is convenient for them. Once we noticed that gap, we couldn't ask users to follow the plan. The service should adapt to the users.

That doesn't mean changing things blindly. You have to check whether the core feature still holds up, whether the scope of the change is under control, and whether you can keep your existing technical assets, and then decide. In this case we were able to change the shell and keep the substance, which is why we could make the switch quickly.

