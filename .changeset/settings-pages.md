---
"ikenga-desktop": minor
---

Settings has sixteen pages in four groups, You, Agents, Connections and Ikenga, each using the full width. Old addresses lead to the page that has the setting now, and search takes you to the control itself.

- **Permissions** is new. It lists what Claude Code never asks about and what it always refuses, says which settings file each rule is in, and adds or removes one at a time without touching the rest of the file. Changing a file shared through the repo asks first. A file that isn't valid JSON is reported and never written.
- **Answer from Ikenga** replaces "Hold PreToolUse" in each terminal, with one switch for all of them. Only real permission requests are held, and one nobody answers in five minutes stays in the terminal: it is no longer refused for you. It is off until you turn it on, also for terminals where the old switch was on.
- **Services** shows every service, what uses it, and whether it is set up, missing a key or not used. A saved key is never shown; you can only replace or remove it.
- **Keys** puts conflicts on top and says which action wins and where. Press a key in the search box to find what uses it.
- **Layout** shows, hides and reorders the sections of the Project sidebar.
- **Notifications** chooses what is listed under Needs you, in the desktop app too.
- The **Conversations** switch is on the Engines page.
- **Storage and backup** has backups, data health and folders in one place.
- The Project scope switch works again when you start from Personal.
- An address with a dot after its question mark, such as `/settings/appearance?show=appearance.theme`, opens the page instead of looking for a file.
