---
"ikenga-desktop": minor
---

The Project sidebar:

- Typing in the file search works again. A word starting with "a", "f", "s" and some other letters jumped to a section's heading instead.
- The arrow keys go through files, folders and sessions, not only the headings. Right opens a folder and Left closes it. On Linux and Mac you can also see where you are after a click.
- Each section has a "⋯" for closing the others, moving it and hiding it. That was only on right-click. What Files shows, such as hidden files, is there too, in place of its own line.
- A changed file says "edited", "staged", "new" or "conflict", where it had a letter.
- A long file name is cut in the middle, so you can still tell `round.ts` from `round.test.ts`. The whole name shows when you point at it or reach it with the keyboard.
- When git can't be read, Files says so. Before, it looked as if nothing had changed. For a repository Ikenga doesn't read at all, it says why.
- The number of changed files in the status bar counts each file once. A file that was staged and then edited again counted twice.
