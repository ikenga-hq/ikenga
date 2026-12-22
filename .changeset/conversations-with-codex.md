---
"ikenga-desktop": minor
---

Conversations can run on Codex too, on the server and in the desktop app, with your own `codex` and its models. Commands, edits and tool servers ask first, whatever rules you saved in Codex, and so does anything a subagent does. Looking around in the project doesn't ask. Tried with Codex 0.179; on Windows itself it needs WSL.

Also fixed: Codex shows as signed in when it keeps its sign-in in the system's keyring.

Also fixed: with the desktop app installed, Codex refused to start, in a terminal too ("invalid transport"). The app had added its own tool server to `~/.codex/config.toml` under a name Codex can't read. It corrects that the next time it starts.
