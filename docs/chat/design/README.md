# Conversation view: visual design

**Status:** design for review · **Date:** 2026-12-22 · **Follows:** [`../spec.md`](../spec.md) §9 and [`../adr-conversation-view.md`](../adr-conversation-view.md)

Open [`conversation-view.html`](conversation-view.html) in a browser. The bar at the top switches state, width and theme. Each state has its own address, such as `#approval`. All content is invented and replies are scripted. The page is a drawing of the design, not code to copy into `src/`. The shell around it follows the [Ikenga design system](https://claude.ai/artifact/RuuGvxGFncdR3QRbsVHowZ) (a private page). Its terminal pane is only a backdrop.

## The design in short

A turn is a **record**, not an exchange of bubbles. Your prompt heads it, the work runs down one column in the order it happened, and a closing rule carries the time and cost. Icons for the agent's work hang in the left margin, so prose and work share one text edge.

Two other directions were drawn and rejected. `#directions` shows all three.

| Direction | Why not |
|---|---|
| Exchange (bubbles, work tucked under each reply) | One prompt can lead to dozens of actions. They shrink to "Used 9 tools", which breaks product principle 2 |
| Two columns (talk left, work right) | Breaks the order of events, truncates paths in a split pane, and needs a second design for the phone |

## Decisions

1. **The pane decides the layout, not the window.** One container query at 520 px. Below it, icons move inline, buttons share rows, and the engine label, header cost and "Open in terminal" button leave their places. The engine stays in the header subtitle; the other two are in the session menu.
2. **The phone uses `data-density="spacious"`.** That gives 16 px text, which also stops iOS zooming into inputs. `spacious` alone is not enough for touch: `--btn-h` is 36 px there, so controls take at least 44 px.
3. **An approval separates fact from claim.** Ikenga writes the heading from the tool type ("Claude wants to run a command"). The engine's own description comes from the model, so it is quoted as "Claude says".
4. **The exact command is never shortened.** It wraps, has no "show more", and the buttons come after it. Ligatures are off, because JetBrains Mono otherwise draws `!=` and `===` as different shapes. Set this after any `font:` shorthand, which quietly turns them back on. It applies to diffs and output too.
5. **"Always" shows the rule it would save** before you press it. Rules are often wider than the command.
6. **Deny is a plain button, not a red one.** Denying is the safe choice. Red is kept for things that failed. The existing phone inbox changes to match. Decided by the user on 2026-12-22.
   In Bronze Shrine the shell paints primary buttons in `--danger`. "Allow once" is exempt and uses `--primary`, as in the prototype. Decided by the user on 2026-12-22.
7. **A question is sent in two steps:** choose, then "Send answer". The recorded question format allows several questions and multiple choice, which one-tap buttons can't express. It also makes a stray tap harmless. Decided by the user on 2026-12-22.
8. **Focus never moves to a new approval by itself.** Someone may be typing, and `A` means allow. It is announced, and "Jump to latest" becomes "Claude needs you".
9. **The queue is held after a stop, a failure or a server restart.** It says why, and waits for "Send now". Sending any message, including "Continue" or "Send it again", also releases it: the queue then follows when that turn finishes. The hold was decided by the user on 2026-12-22.
10. **Stopped and parked are not errors,** so neither is red. Failed and interrupted are.
11. **State is a shape and a word;** colour only repeats it.
12. **Missing and blocked are different.** A control the engine lacks is absent. One this person can't use stays, with the reason. Costs a reviewer may not see are left out, with no placeholder.
13. **Links show their host** in the text, because a phone has no hover.
14. **Edits, commands, subagents and artifacts end a group.** Only reads and searches fold into "6 steps". A group containing a failure starts open.
15. **The engine's logo sits beside the session name** in lists, tabs, the conversation header, the composer and the engine picker. Requested by the user on 2026-12-22. It comes after the state mark, because state matters more, and has the engine's name as its label. It is one colour: colour here means state, and Claude's orange would read as "needs you" or arriving text. Codex uses the Codex logo, as in the rest of the app. Decided by the user on 2026-12-22.
    The logos come from `@lobehub/icons`, which the app already uses (`src/shell/claude-config/engine-glyph.tsx`). That component draws coloured logos and has no OpenCode, so it needs a one-colour version and OpenCode.
16. **One main button on screen.** While a request is open, it is "Allow once" or "Send answer", and "Send" is plain. After a failure, "Send it again" goes plain once you have typed a message.
17. **A proposed edit wraps inside its request card,** so nothing you are asked to allow is hidden sideways. Elsewhere, code scrolls.
18. **Another engine is chosen in the same menu as the model,** in a part of its own called "Continue with another engine". Each unfolds to its models only when pressed, because asking for them starts that engine's own command. One that can't be used stays, with what to do about it.
19. **Before a conversation goes to a company that hasn't had it, a dialog says who gets what.** "Continue with GPT-5.5" and "Stay with Claude" name the outcome. Nothing is asked before the first message, or between two models of one company.
20. **A switch is a line in the conversation, where it happened.** It says who answers from there and how much was passed on. Names, logos and errors above it stay with the engine that had the conversation then.

## Shared design system

At the user's request on 2026-12-22, this view uses the shared Ikenga design system for its frame, buttons, request card, notices, rows, menus, instruction box, state marks and proposed colours. The rest is specific to the conversation: turns, work rows, diffs, the composer's tools, the viewer and the phone layout.

The frame's "Go to anything" search and "need you" button reopen a locked layout decision (D-01) that hasn't been approved yet. This view works without them.

Checked against its version of 2026-12-22 (`1797932424-a259`). Nothing differs from it on purpose. The engine logos are new here and not in the system yet. These parts started here and are now in the system: the list in the request card (decisions 3 and 5), the whole command in an answered request (decision 4), the count on the phone's "Needs you" tab, and the still caret where a reply is arriving.

Not drawn: the button that replaces the sidebar below 1100 px.

## Images, video and documents

Requested by the user on 2026-12-22, who also decided that viewing and attaching ship together. The other details below are proposals. See `#media`, `#viewer`, `#document`, `#blocked` and `#attach`.

The app already has viewers for images, video, audio, PDF, Word (.docx), Excel, CSV, JSON, Markdown, HTML and code (`src/viewer/auto-router.tsx`). The conversation previews files and opens those viewers. It needs no new renderers.

1. **Pictures and video preview in place.** Up to four show in a grid; past that, the fourth says how many are left. Nothing is cropped, because the edge of a screenshot may be the point.
2. **Nothing plays by itself.** Video opens in the viewer. Audio has a small player in the conversation.
3. **Documents are rows** with name, type and size. Artifacts use the same row, with their title and path.
4. **Open goes beside the conversation on desktop,** reusing the neighbouring pane or splitting. On the phone the viewer covers the screen, and Back returns to the same place.
5. **Previous and Next stay within one group of files.** "Mention" adds the file's `@path` to your message.
6. **A file that can't be shown says why** and offers Download. The reasons follow the existing viewer: unsupported type, or over 25 MB. A file that is gone says so and has no button.
7. **Web images wait for "Load image"** and name the site first (spec §10).
8. **Attach by choosing, pasting or dropping.** The phone also offers the camera. Send waits for uploads. A refused file goes first in the list, says why, and is left out of the message.
9. **Pictures Claude looked at** appear when you open that step.
10. **Attachments are kept with the session,** outside the project folder, and deleted with it. Decided by the user on 2026-12-22. The engine must be allowed to read that folder, or it will ask each time.

## Components

Proposed for `src/conversation/`. Existing components are reused where named.

| Component | Main props | States | Tokens |
|---|---|---|---|
| `ConversationView` | `session`, `items`, `access` | loading, new, ready, not connected | `--bg-base`, `--body-size` |
| `ConversationHeader` | `title`, `engine`, `project`, `state`, `cost?` | one per session state, renaming | `--border-soft`, `--text-h4` |
| `EngineLogo` (one-colour version) | `engine`, `size` | Claude, OpenCode, Codex | `--fg-muted` |
| `SessionStateMark` | `state` | needs you, working, ready, failed, interrupted, parked, in a terminal, offline, reconnecting | `--achievement-mark`, `--live-mark`, `--danger-mark`, `--fg-muted` |
| `PromptBlock` | `text`, `device`, `at` | sent | `--bg-raised`, `--border`, `--radius-md` |
| `ReplyText` (`markdown.tsx`) | `content`, `streaming` | streaming, done | `--font-body`, `--ember` for the caret |
| `ReasoningRow` | `duration`, `text?` | closed, open; no arrow when the engine sends no text | `--fg-muted` |
| `StepGroup`, `StepRow` | `steps`, `duration` | running, closed, open, failed (starts open) | `--border`, `--font-mono` |
| `EditCard` | `path`, `hunks` | done, proposed | `--live-wash`, `--live-mark`, `--danger-wash`, `--danger-mark`, `--bg-sunken` |
| `CommandCard` | `command`, `tail`, `hiddenLines`, `exit` | running, passed, failed, stopped | `--bg-sunken`, `--font-mono` |
| `SubagentRow` | `task`, `steps`, `result` | running, closed, open, failed | as `StepGroup` |
| `FileRows` (also artifacts) | `files` | can open, can't preview, gone | `--bg-surface`, `--border`, `--radius-lg` |
| `MediaGrid` | `files` | one, several, more than four | `--bg-sunken`, `--radius-md` |
| `AudioCard` | `file` | paused, playing | `--bg-surface` |
| `WebImage` | `host`, `url` | not loaded, loaded | `--bg-surface` |
| `AttachmentList` | `items`, `onRemove?` | ready, uploading, refused; sent | `--bg-base`, `--danger-mark` |
| `FileViewer` (wraps `ViewerRouter`) | `files`, `index`, `canMention` | beside, full screen | `--bg-base`, `--bg-sunken` |
| `AskCard` | `ask`, `canDecide`, `reason?`, `rule?` | open, sending, read-only, answered here, answered elsewhere, expired | `--achievement-wash`, `--achievement-mark`, `--primary` |
| `QuestionCard` | `questions`, `canAnswer`, `reason?` | open, sending, read-only, answered here, answered elsewhere | as `AskCard` |
| `TurnEnd` | `reason`, `duration`, `cost?` | finished, stopped | `--chip-carve`, `--border` |
| `FailureCard` | `title`, `body`, `raw?`, `actions` | failed, interrupted, parked (calm) | `--danger-wash`, `--danger-mark`; calm: `--bg-surface`, `--edge` |
| `NoticeRow`, `UnknownRow` | `text`; `event` | shown; closed, open | `--fg-muted` |
| `JumpButton` | `needsYou` | hidden, latest, needs you | `--shadow-2`, `--radius-pill` |
| `Queue` | `items`, `held` | waiting, held | `--bg-surface` |
| `Composer` | `draft`, `state`, `caps`, `reason?` | empty, ready, queueing, not connected, closed with a reason | `--bg-sunken`, `--edge`, `--radius-lg` |
| `SessionRow` (`list-row.tsx`) | `session`, `showProject` | one per session state, current | `--bg-raised`, `--fg-muted` |
| `NewSession` | `projects`, `engines`, `lastKind` | ready, starting, no engine | `--font-display`, `--text-h1` |

`AskCard` also replaces the card in the phone's inbox, so the two can't drift apart. "Sending" and "starting" are not drawn in the prototype: disable the buttons and keep their labels.

### Colours for words and edges

Several status tokens are too faint to be text. In Dusk Wood, `--danger` is 3.3 to 3.9:1 in dark mode and `--achievement` is 2.4 to 2.9:1 in light mode; text needs 4.5:1. `--fg-faint` is 2.5 to 3.1:1 in both. `--primary` on the dark ground is 2.7:1, so it can't be a focus ring either.

The prototype uses the design system's proposed colours, one fixed value per theme and mode. If the design is accepted, they belong in `@ikenga/tokens`:

| Name | Use |
|---|---|
| `--danger-text`, `--achievement-text`, `--live-text` | words |
| `--danger-mark`, `--achievement-mark`, `--live-mark` | state marks, card edges |
| `--danger-wash`, `--achievement-wash`, `--live-wash` | failed notice and removed lines, request card, added lines |
| `--edge` | edges of controls |

Focus is a 2 px `--fg` outline, as on the rail. `StatusChip` puts `--achievement` and `--danger` on text, so this view doesn't use it. That component needs the same fix.

## Keyboard

New bindings go in the keymap registry under a new `conversationFocus` key. None clashes with a current default. On macOS, `Alt+Up` and `Alt+Down` normally move the cursor by paragraph in a text field; the design takes them over in the composer.

| Key | Where | Does |
|---|---|---|
| `Enter` / `Shift+Enter` | Composer, desktop | Send or queue / new line. On a phone `Enter` is a new line |
| `Mod+.` | Conversation | Stop the turn |
| `Alt+A` | Conversation | Go to the open approval or question |
| `A` / `D` | Focused approval | Allow once / deny (existing bindings) |
| `Alt+Up` / `Alt+Down` | Conversation | Previous / next turn |
| `Escape` | Composer | Move to the messages; the draft stays |
| `/` / `@` | Composer | Commands / project files. Arrows move, `Enter` picks, `Escape` closes |
| Arrows | Tabs, menus, choices | Move between items |
| `Left` / `Right` | Viewer | Previous / next file |
| `+` / `-` | Viewer, picture | Zoom |
| `Escape` | Viewer | Close; focus returns to the file's button |

"Always for this project" has no key, on purpose.

## Accessibility and motion

- The message list has `role="log"` with its own announcements off. A separate polite region reads finished paragraphs, new approvals and questions, answers and turn ends.
- The connection strip sits under the title row, because losing the connection affects the whole window. On the phone it sits under the header.
- Loading shows nothing for 0.3 seconds, then still grey rows. After 10 seconds it says what is slow and offers "Try again".
- With reduced motion, text appears a paragraph at a time, and the pulse and the ember line stop.
- Scrolling up must stop following at once, before the next piece of text is drawn, or a reader is pulled back to the bottom.
- When `Enter` closes a field and focus moves to a button, cancel the key press. Otherwise the same press clicks the button. The prototype's rename field had this bug.

**Checked** in Chromium with a script: every state, in three themes, light and dark, at four widths. It found no text under 4.5:1, no control edge or state mark under 3:1, no phone target under 44 px, no desktop target under 24 px and no sideways overflow. The target check skips links inside prose, the contrast check skips disabled buttons, and the edge check skips filled primary buttons, whose labels carry them. Twenty-two interaction tests passed. Dusk Wood was reviewed by eye on phone and desktop, light and dark, though not every state in every combination. Kola Daylight and Bronze Shrine were spot-checked by eye.

**Not checked:** a screen reader, a real phone and its on-screen keyboard, Safari or Firefox, pinch zoom, playing real media, 200% text size, or very long sessions.

## Points for the spec

These are gaps or tensions the design ran into, written before the spec was merged. The spec now answers 3 (§6.1) and 8 to 12 (§6.6), and part of 1 (§6.3 says who answered, by device name). The rest are still open.

1. **§6.3: who answered.** "Someone else already answered" needs the person, device, decision and time. `ask_resolved` is described as carrying only the notification id.
2. **§7: the rule behind "Always".** The card needs the exact rule text. Claude sends it in `permission_suggestions`.
3. **§6.1: the queue after a stop, failure or restart** is undefined. It is held (decided, see decision 9).
4. **§4.2: what Continue sends** is undefined. The design sends a visible "Continue where you left off."
5. **§9.1: failures start open.** Agents often run a test that fails and then fix it, so long sessions may show many open failures. The design follows the spec. Closing them once a later run passes may read better.
6. **§9.2: `disabledReason` wording.** "Needs dispatch — this device is View only" uses an internal word. The design adds a plain sentence above it.
7. **§9.4: the phone header.** The current header shows the person, the server and "Forget this device". The design keeps the first two above the tabs and needs a home for the last.
8. **§6.3: which files get a preview?** `artifact` is the only file event. A picture made by a command, such as a screenshot script, appears only as text in its output. The host needs a file event with path, type and size, or a rule for finding them.
9. **§6.1: how a file gets to the server.** `prompt` has `content[]`, which can carry or point to a file, but no upload path or progress is defined. The storage place is decided: with the session, outside the project folder, deleted with the session. The spec leaves attachments to phase 7, but viewing and attaching now ship together (decided by the user on 2026-12-22). So the spec needs to define the upload and move attachments to the same phase as viewing.
10. **§5: `DriverCaps` covers images only.** Other attachments could be saved on the server and passed to the engine as a path. An engine without images would then get the path too, or refuse; the spec should say which.
11. **Files change after a turn.** Previews show the file as it is now, not as it was. The design says so only when a file is gone.
12. **iPhone photos are often HEIC,** which the viewer can't show. The upload should convert them to JPEG.

## Open questions

| # | Question | Recommendation |
|---|---|---|
| 1 | Should a denial be able to carry a reason? Claude accepts one; `permission_decide` has no field for it | Later |
| 2 | Should starting a conversation get its own shortcut? | Not yet. The palette covers it |
| 3 | Is 25 MB per attachment right? It matches the existing preview limit | Yes, until real use says otherwise |
