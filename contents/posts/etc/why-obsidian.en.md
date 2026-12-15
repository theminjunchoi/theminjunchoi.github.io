---
title: Why I chose Obsidian over my old blog
date: 2024-01-10 13:23:24
updated: 2025-07-10 15:56:01
publish: true
tags:
  - obsidian
---
I've always felt that writing things down matters. Rather than showing off what I had learned or accomplished, I wanted to give my thoughts and the things I studied some structure so I could easily find them again later, and I wanted that to become one more asset of mine. So starting the year before last, I tried blogging with one tool after another, and in the end I wasn't happy with any of them.
## Productivity
The one thing I wanted was productivity. In the end, the only reason I blog is to jot down thoughts that pass through my head, and my old [blog built with Nuxt](https://github.com/theminjunchoi/ex-blog) fell short on productivity. I had to open my laptop to write a single post, and I padded posts and hunted for pretty sentences just so my writing would look impressive. Even when I recorded what I studied, most of it was focused on tidying things up rather than on learning. Looking back now, every single part of it seemed to eat up far too much time. That's when I found Obsidian.
## The current blog
### obsidian
I found out about Obsidian while reading a book called Building a Second Brain. I started using it because it is good at showing how notes relate to each other, and there are lots of plugins, so it seems easy to customize for how I use it. These are the plugins I use.
- Omnisearch
- Templater
- Update time on edit
- Outliner
- Checklist
- Calendar
- MindMap
- Obsidian git
### Gatsby
My old blog was a static site built with Nuxt. I had two reasons for moving from Nuxt to Gatsby.

First, the blog I used to run was built with Nuxt2, and Nuxt3 came out while I was away doing my military service. At first I tried to migrate, but it wasn't as simple as I expected. The biggest problem, which I'll also mention briefly below, was that when Nuxt moved to a new version, the node modules that supported it had to be updated to match, and the Vue ecosystem didn't respond that quickly. So even if I migrated, I'd lose features I had been using. I even tried patching the node modules myself, but there was no way I could get through that much work while I was home on leave.

The second reason was simply that I wanted to compare a Vue-based framework with a React-based one. I wanted to try several frameworks and find the one that suited me and felt comfortable, and it started from plain curiosity about how different they really were. I'll need to use it more to be sure, but the ecosystem around the framework does seem a bit better on the React side than on Vue. It's true that there are more node modules for it, but more than that, it seems easier with React because the node modules quickly catch up when the framework releases a new version. The difference probably isn't that big, though, and Vue is still the one I'm more used to.
### Sync: Working Copy
Obsidian has a feature called Obsidian Sync, which syncs across devices if you pay for a subscription. I sync my laptop, iPad, and iPhone with an app called Working Copy instead. In the end it syncs through GitHub. It may be a bit less convenient, but I use it this way because I can push commits whenever I want and version control seems easier.
