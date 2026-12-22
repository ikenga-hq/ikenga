---
"ikenga-desktop": minor
---

A Changes tab: see what changed in a project, choose what goes in the next commit, commit it, and revert what you don't want.

- Files are listed under the session that changed them, where its hooks reported the edit and the lines still match. Everything else is under "Not known". A file two sessions changed is listed under both, each with its own lines.
- Tick a file, or single parts of it, to put it in the next commit. A tick is Git's own staging, so what you stage in a terminal shows here too.
- Commit runs your project's own hooks and signing, shows what they print, and can be stopped. Nothing is pushed. What an agent stages while the hooks run stays out of the commit.
- Reverting a file, a part, or everything one session changed saves a full copy first. Undo puts it back, and so does "Saved copies" later on. It never overwrites a newer change. Copies are kept until you delete them, and the list says how much space they use. Settings, under Storage and backup, counts them all and clears the ones whose project folder is gone.
- A commit can be undone while it is the newest one and hasn't been pushed.
- If something changed since you looked, nothing is done and the list is refreshed. During a merge or a rebase the tab only shows.
- In a shared project, people who can write may tick and revert, which the audit log records, and only the owner commits.
- The sidebar's Files has "All" and "Changed", and its badges no longer need the git package on macOS and Linux. The branch and the count of changes in the status bar open the tab. On Windows the tab isn't available yet, and says so.
