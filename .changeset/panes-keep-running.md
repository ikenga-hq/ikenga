---
"ikenga-desktop": minor
---

Closing a tab no longer ends what runs in it, and one pane can fill the window.

- Closing a tab or a pane with an agent or a command still running asks first: keep it running, end it, or cancel. Closing several asks once, with one list of what is running and what isn't saved, and Cancel changes nothing. A shell at its prompt closes as before.
- What you keep running is under "Running, not open here", in the status bar and in the + menu, where you can open it again or end it.
- An agent that closes a pane can't end anything: what runs in it goes on, and the agent is told so.
- "Reopen last closed tab" brings a running terminal back as it was. One that has ended says so and offers to start again.
- Closing a file with unsaved changes offers Save, next to Discard and Keep editing. If it can't be saved, nothing closes. Text and Markdown files now keep unsaved changes through a restart as well.
- Maximise a pane with ⌘⇧↩ (Ctrl+Shift+Enter), its button or its ⋯ menu, and bring the others back the same way. The others keep running, and terminals keep their size. In a narrow window, one pane is shown at a time.
- Opening a panel no longer takes the keyboard back from a button you had already moved to.
- In Changes, a file on a drive that keeps times in whole seconds shows as being written for two seconds after a change.
