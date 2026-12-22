# Building the conversation view

Step 3 of [`spec.md`](spec.md) §11, split into parts that can be built at the same time. Delete this file when the step is done.

The looks and behaviour are in the design: `docs/chat/design/README.md` and `conversation-view.html`, on `claude/chat-interface-design` until [#551](https://github.com/ikenga-hq/ikenga/pull/551) is merged. Where the design and the spec disagree, follow the design for looks and the spec for everything else, and report it.

| Part | Branch | Owns |
|---|---|---|
| 1. Files on the server | `claude/conversation-files` | Spec §6.6: the attachment routes, `session_host/files.rs`, images to Claude, the `file` event, `session_delete`, device names in `by` and `from`; `src/conversation/session-files.ts` |
| 2. The desktop app | `claude/conversation-desktop` | The session host in the Tauri app, its commands and channel, the shared socket logic taken out of `server/chat_ws.rs`, approvals and notifications there; the desktop side of `src/lib/transport/chat-client.ts` |
| 3. Reading | `claude/conversation-timeline` | `model.ts`, `use-session.ts`, `timeline.tsx` and everything in it, file rows, previews and the viewer, `conversation.tsx` with its header, `engine-logo.tsx` |
| 4. Writing | `claude/conversation-composer` | `composer.tsx`, attachments in it, the queue, `ask-card.tsx`, `question-card.tsx`, `new-conversation.tsx` |
| 5. Places | `claude/conversation-places` | The `conversation` pane kind, the phone's three tabs, notifications, the palette, Explorer, seats, Automations, keymap entries and the settings switch |

## Rules

- `src/conversation/contract.ts` and `files.ts` are what the parts share. The placeholder files already have the right names and props, so everything compiles from the start. Need a change there? Keep it small, say so in your report, and don't change what another part relies on.
- Stay inside your part. If you need something from another, use its placeholder and test against made-up data.
- Everything stays behind `workspace.conversations`, off by default. With it off, nothing in the app looks different.
- Branch from `claude/friendly-edison-mng91d`. Push only to your own branch. No pull request: the parts are put together on that branch.
- Model output is untrusted (spec §10): no raw HTML, no web images until asked, real link targets, control codes stripped.
- Text people read is plain and short. No internal words such as "dispatch" or "session host".
- WCAG 2.2 AA (spec §9.5). Use `src/conversation/status-colours.css` for status words, marks and washes.

## Checks

- Rust: `cargo test --lib --no-default-features` for what you touched, `cargo test --lib server::parity`, and `cargo check --lib` for the desktop build. On a server change, also `bun run scripts/server/verify-sessions.ts`, which needs the real `claude` but no account.
- Frontend: typecheck, the tests near what you touched, Biome on your files, and a look at the result in Chromium at 390 px and 900 px, dark and light.
- Say what you did not check.
