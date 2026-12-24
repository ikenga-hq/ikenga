---
"ikenga-desktop": patch
---

Renaming, moving or deleting a link in Files now changes the link itself. Before, the file or folder it leads to was renamed, moved or put in the trash, and the link stayed.

- This holds for links to files and to folders, for junctions on Windows, and for links that lead nowhere, in the app and on a server.
- On Windows and on a Mac, a link that works can't be moved to the trash from Ikenga yet, because the system's trash might take what it leads to. Ikenga says so before it does anything.
- A link that one of your project folders is reached through stays where it is.
