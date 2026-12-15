---
title: "Who will use our service? Defining personas to pin down our target users"
date: 2025-07-08 09:44:21
updated: 2026-03-02 16:23:59
publish: true
tags:
  - Woowa Tech Course
  - ZZOL
  - Planning
series: ZZOL Dev Log
---
# Coffeebbang (CoffeeShout): a coffee bet even people with terrible luck can enjoy
## Goals
- Make coffee bets fun!
- No more of the same rock-paper-scissors every day!
## Core feature
- A weighted roulette system driven by mini games
## Feature details
1. Create a room.
    1. Others can join with an invite code.
2. Users enter the room.
    1. Pick a menu item.
3. Adjust the odds through mini games.
4. Spin the roulette to pick the loser.
5. The loser checks the order list and goes to place the order.
## User personas
Baseline assumption: they make coffee bets often

| **Type**        | **Definition**                | **Needs**                              | **Pain points** |
| ------------- | --------------------- | ----------------------------------- | --------------- |
| **Coffee-addicted office worker** | An office worker who lives on americanos every day | Wants free coffee <br/> Wants a fun way to pick who pays | Wants a fun way to decide who pays for everyone  |
| **Terrible luck (Rookie)**    | Someone with bad luck who ends up buying coffee every time     | Lower odds of being picked                            | Keeps getting picked when luck is bad     |

### Persona details

| **User type**    | **Persona details**                                                                             |
| ------------- | --------------------------------------------------------------------------------------- |
| **Coffee-addicted office worker** | **Name:** MJ (27, marketer) <br/> **Goal:** A caffeine fix after lunch <br/> **Needs:** Short on dopamine, wants coffee to at least be fun. |
| **Terrible luck**        | **Name:** Rookie (25, backend developer) <br/> **Goal:** Don't get picked today! <br/> **Needs:** Lower odds of being picked               |

### User scenarios and requirements

| **Persona** | **Scenario (usage flow)**                                   | **Requirements**                                         |
| -------- | -------------------------------------------------- | ------------------------------------------------ |
| **Rookie**   | Lunch → coffee bet with teammates → join the service → pick a menu item → mini game → check the result | 1. Mini games <br/> 2. Lower odds of being picked after a win <br/> 3. Check the order list |

### User story
**Can't live without caffeine: Rookie**
- **Requirements:** Pick the loser in a fun way and see the order list easily
- **Story:** "I'm definitely not getting picked today!"
- **Acceptance criteria:**
    - **Given:** Rookie, Monday 13:00, coffee bet with teammates after lunch
    - **When:** Enters a Coffeebbang room and clicks the 'Join' button
    - **Then:** Roulette draw after the mini game, and if picked, can easily check the order list
