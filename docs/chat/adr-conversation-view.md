# ADR: a session can be read and continued as a conversation

**Status:** accepted 2026-12-22; built for Claude, off by default until it has been tried on a real phone · **Amends:** ADR-019, ADR-021, `PRODUCT.md` ("Positioning")

The ADR number is assigned in the workspace repository, where the other ADRs live. ADR-019 and ADR-021 are not in this repository; what is said about them here comes from `CLAUDE.md`, `PRODUCT.md`, `CHANGELOG.md` and the Companion's conformance test.

## Decision

1. **A conversation is a view of a session.** It sits beside the terminal view and the run record. It is not a new kind of object with its own history.
2. **The server owns the running session.** Devices attach to it and detach from it. Closing a laptop or locking a phone never stops a turn.
3. **The engine's own history stays the record.** Ikenga keeps an event log so a device can catch up, and can rebuild that log from the engine.
4. **The Companion does not change.** It shows state only. Its conformance test stays, and gains a ban on importing the conversation renderer.
5. **The terminal remains a full way to work.** A person can move a session between the two views, with one of them in control at a time.

`PRODUCT.md` changes from "No chat UI: the terminal is the conversation and the shell shows state around it" to: "The terminal and the conversation view are two ways into the same session. State, cost, permissions and outputs stay visible around both."

## Why reopen this

The chat surface was removed in v0.7.0, and Chi runs, seats and terminals replaced it. That works at a desk. Three things have changed since:

- **The phone client exists, and a terminal is a poor fit for a phone.** `/remote` can send an instruction but cannot show the reply.
- **The server exists.** Work now runs on a machine nobody is sitting at, so state needs to reach whichever device is at hand.
- **Engines have better structured interfaces.** Codex and OpenCode can both send approvals to a client as data, so there is no need to scrape a terminal.

## What went wrong before, and what prevents a repeat

| Earlier design | This design |
|---|---|
| `chat_sessions` and `chat_user_turns` were a second store, deleted in migration 0060 with no way to carry conversations forward | Sessions are `chi_cache` rows, which seats, lists and notifications already understand. Conversation text stays with the engine |
| The chat was a pane of its own, separate from terminals and runs | One session, several views, one address |
| The daemon's chat socket cancels the turn when the socket closes | The session outlives every socket |

## Options considered

- **Keep the terminal as the only conversation.** Cheapest, but the phone stays unable to show a reply.
- **Render the terminal better on phones.** Keeps one surface, but approvals, diffs and questions would still have to be scraped from terminal output. `docs/remote/terminal-permission-notify.md` §2.1 already rejects that.
- **Point people at another app** (Claude's Remote Control, Paseo, Happy). Good at phone control, but none of them knows about Ikenga's projects, seats, roles, approvals or artifacts.
- **Conversation as a view of a server-owned session.** Chosen.

## Consequences

- Ikenga takes on a session runtime, with drivers that have to follow changes in each engine's protocol. `bun run engine:probe` checks a new CLI version against what the drivers rely on.
- `PRODUCT.md` and `CLAUDE.md` now point here. `CLAUDE.md`'s engine section still describes a `src/chat/` that no longer exists; rewrite it when the session host lands. The README still advertises a chat window and `⌘⇧T` for a new chat; both were removed.
- Principle 2, "the agent's work is visible, never hidden in a chat", becomes a requirement on the view: tool calls, cost, approvals and artifacts show as their own elements.

The design is in [`spec.md`](spec.md).
