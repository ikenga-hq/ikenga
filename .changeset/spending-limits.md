---
"ikenga-desktop": minor
---

Ikenga now keeps track of what AI use costs, for each person and each agent, and lets the owner set a monthly limit.

- Costs are saved from conversations, one-off runs and Claude terminals, and stay after a restart. Where an engine doesn't say what it cost, that is shown as not known.
- The owner can set one limit for everybody, one for every agent, or a different one for anybody. Nothing is limited until a limit is set.
- At 80% of a limit the owner and the person get a notification. At the limit a Claude conversation starts nothing new: the message waits, the conversation says why, and the owner is asked whether to allow more.
- What somebody spends with their own Claude sign-in is shown only to them and counts towards no limit.
- Terminals and other engines only warn for now.
