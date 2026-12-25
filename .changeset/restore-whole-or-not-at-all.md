---
"ikenga-desktop": patch
---

Restoring a backup goes in whole or not at all, on the desktop and on a server, whenever it is interrupted: the next start finishes it or brings back what was there. On a server, what sessions write while a restore is under way isn't lost when the restore fails. The database from before is kept as `ikenga.db.before-restore`.
