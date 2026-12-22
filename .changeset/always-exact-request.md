---
"ikenga-desktop": minor
---

"Always for this project" on a request card now covers only the exact request. It used to allow the whole tool, so saying Always to one command allowed every command, for everyone who has the repo.

- The rule is for that one command, that one file, or that one connected tool. For a web page it covers the site, which is as narrow as Claude Code's rules go, and the card says so.
- The card shows the exact rule and its file before you choose. Afterwards it says what was saved, or why it wasn't.
- It is saved in your own file for the project the request came from (`.claude/settings.local.json`), not in the file shared through the repo. If Git doesn't ignore that file, the card says so.
- When a request can't be written as a rule for just itself, such as a command with `*` in it, only Allow once and Deny are offered.
- A settings file that can't be read is never written to.
- Rules saved before stay as they are. See and remove them in Settings › Permissions.
- Requests from engine threads no longer offer Always, in Needs you, on Home or on the phone. It saved nothing there and worked like Allow once.
