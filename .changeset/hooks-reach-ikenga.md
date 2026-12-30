---
'ikenga-desktop': patch
---

Claude in a terminal reaches Ikenga when your computer has a proxy set for command-line programs. Until now it asked the proxy, so its cost, steps and requests were missing, and Claude showed "hook failed, exited with code 7" at every step.

When Claude can't reach Ikenga for another reason, it no longer shows that at each step. The line above the terminal says it instead, after a minute.
