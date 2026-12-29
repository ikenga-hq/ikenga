---
"ikenga-desktop": minor
---

On a server with accounts, the owner can connect GitHub once and choose which people and agents may use it, in Settings › Access.

- The owner pastes one GitHub token. Ikenga checks it, keeps it encrypted on the server, and adds it to a request only as the request leaves for GitHub. No person and no agent gets to see it.
- Everybody else starts with nothing. The owner gives a person or an agent one of three levels: look, use but ask first, or use. It counts in the projects they choose, or in all of them, with an end date if they want one.
- An agent never has more than the person it works for.
- When something has to be asked first, like merging a pull request, it waits. The exact request shows under Needs you, on a phone too, with "Allow once", "Deny", and "Always for this project". Only a person can answer.
- Somebody without access can ask for it. Only an owner can give it, and can change what was asked for first.
- Deleting for good doesn't ask unless the owner turns that on for a person or an agent.
- Ending access, disconnecting GitHub and ending somebody's access to the server take effect at once, also in what is running.
- Agents reach it through two settings in their environment, `IKENGA_GITHUB_URL` and `IKENGA_GITHUB_TOKEN`. Pushing and cloning with git, and the `gh` command, don't go through it yet.
- Who was given what, and every answer, is in the audit log.
