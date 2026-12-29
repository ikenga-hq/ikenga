---
"ikenga-desktop": minor
---

Settings has a new page, Access. It shows which services have a saved key, which AI accounts are signed in, and what each of your agents and packages can use. Pick any of them to see why: which key, where it is kept, how it reaches them and when it was last used. The page only shows. Services, Secrets and Engines still change things.

The audit log now records when a saved key is used, saved or removed in the desktop app: the key's name, and which package or site it was for. It never holds the key itself, or any part of it. Uses close together are one entry. "Saved keys only" under "What happened" shows just these.

Services also lists GitHub, Linear, OpenRouter and AI/ML API, and knows the other names that teams save a GitHub or Linear key under.

In a browser, Access isn't here yet, and keys used in a browser or on a server aren't recorded yet. The log also can't say yet which agent asked for a key, only that a program on your computer did.
