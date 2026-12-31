# Conversation view: spec

**Status:** accepted; steps 1 to 4, 6 and 7 of §11 are built, and Codex of step 5, still to be tried on a real phone, and §4.4 lists what is left out · **Date:** 2026-12-22 · **Decision record:** [`adr-conversation-view.md`](adr-conversation-view.md)

Read and continue any agent session, from the desktop or a phone, whichever engine runs it.

Code references are to `main` at `1ac6b629` (v0.32.3). **Verified** means checked in that code or against the real CLI for this draft. Anything else is marked as a proposal or as unverified.

---

## 1. Scope

**First release (Claude Code):** start, read, continue and stop a session; answer its approvals and questions; do so on desktop and phone; close the device without stopping the work.

**Next:** OpenCode, then Codex, then moving a session between the conversation and a terminal, then attachments.

**Not in this spec:** native mobile apps, voice, a phone layout for the full workspace, a git worktree per session, and one view across several servers.

**Added 2026-12-29:** going on with another engine inside a session (§5.6). Until then a session kept the engine it started with.

## 2. What exists today

| Piece | State | Use |
|---|---|---|
| `claude/session.rs` | Keeps Claude's input open and handles follow-ups, approvals, questions, mode changes and interrupt. Needs a Tauri `AppHandle`, so desktop only | Move the core out and reuse it |
| `/ws/chat/:id` (`server/chat_ws.rs`) | Drives Antigravity only; cancels the turn when the socket closes; has no replay | Keep the path, replace the protocol |
| `src/lib/transport/chat-client.ts` | Client for that socket; no screen uses it | Rewrite |
| `chi_run` / `chi_resume` | One prompt per process. Claude's input is closed after the prompt, so an approval request can't be answered | Keep for one-off and scheduled runs |
| `chi_cache`, `iyke_seats` | Run record, and a named slot pointing at a run or a terminal | Extend `chi_cache`; seats work unchanged |
| Ask routing (`notifications/routing.rs`) | Classifies, routes, audits and answers asks. `record_ask_for_thread` was written for daemon engines, and none uses it yet | Use as is |
| `claude_read_jsonl` | Returns a Claude transcript as `ChatEvent`s, needs only `sessions` | Read-only history |
| `src/components/markdown.tsx` | In-repo Markdown renderer, raw HTML off by default | Reuse |
| `engines/opencode_acp/server.rs` | A stub: `handle_prompt` returns "done" without running anything | Replace |

## 3. Terms

- **Session:** one conversation in one project. One engine has it at a time (§5.6). Its id is the `chi_cache.run_id`.
- **Live session:** a session whose engine process the server keeps ready between turns.
- **Turn:** one prompt and everything the engine does until it stops.
- **Driver:** the code that speaks one engine's protocol.
- **Handover:** what an engine is told of a conversation that others had before it (§5.6).
- **Controller:** whichever of the conversation or the terminal may send input.

## 4. Architecture

```
 desktop pane        phone (/remote)        iyke / MCP
      |                     |                    |
      +------ attach, prompt, cancel ------------+
                            |
                     Session host                     server::shared::session_host
          state · event log · one turn at a time      (desktop and daemon builds)
               |                         |
            Drivers                  Ask routing ---> inbox, Web Push, audit
   claude · acp · codex · turn-based
```

The host goes in `server::shared`, compiled into both builds, on the pattern `chi_exec` already follows. In a multi-user install it runs inside each person's own child process, so the existing isolation applies and no session can cross accounts.

### 4.1 Rules

1. A session has at most one turn running. A prompt sent during a turn is queued.
2. A socket closing never cancels a turn. Only an explicit cancel, app shutdown or a revoked account does.
3. Every event is written to the log before it is sent to any device.
4. Approvals are answered only through `permission_decide`, never over the chat socket. That keeps routing, sharing rules and audit in one place.
5. A running turn holds an `access::KeepAlive`. **Verified gap:** the idle watcher (`server/mod.rs`, near line 1431) counts terminals, open sockets, recent requests and pairing holds, but not in-process runs. Without this, a server started with an idle timeout can shut down mid-turn once the phone disconnects.
6. App lock keeps today's behaviour: prompts that arrive while locked are dropped, and output waits for the unlock. The turn keeps running and logging.

### 4.2 States

```
starting -> idle <-> running <-> needs_you
              |          |
              |          +-> failed | interrupted     (can be resumed)
              +-> parked                               (process stopped, can be resumed)
              +-> in_terminal                          (the terminal is the controller)
```

- **needs_you** covers approvals and questions.
- **parked:** after 10 minutes idle the process is stopped. The next prompt resumes it, or somebody writing one does (§4.5).
- **interrupted:** the server restarted, or the engine died, mid-turn. That turn is lost and the conversation is not. The view says so and offers to continue.

Surviving a server restart in the middle of a turn is not in the first release. `chi-runner` survives a restart but builds its own command line and takes one prompt, so it can't host a live session as it stands.

### 4.3 Storage

Migration `0075` extends `chi_cache`:

| Column | Meaning |
|---|---|
| `session_mode TEXT NOT NULL DEFAULT 'one-shot'` | `one-shot` (every row today) or `live` |
| `live_state TEXT` | The §4.2 state; null for one-shot rows |
| `title TEXT` | Editable; defaults to the first line of the first prompt |
| `project_id TEXT` | Set at creation instead of inferred from `cwd` |
| `log_epoch TEXT` | Changes whenever the log is rebuilt |
| `archived_at INTEGER` | Hidden from lists. Only `session_delete` removes a session |
| `engine_pid INTEGER` | Its engine process. If the server crashes, the next one ends that process before the conversation resumes, so two engines never write to one conversation |

`status` keeps its current values, so existing readers keep working: `needs_you` is stored as `awaiting_auth`. Rows also get a one-hour `expires_at`. Nothing in this repository deletes rows by it, and nothing may start to for `live` rows.

**Event log:** `<data-dir>/chi-cache/<run_id>.events.ndjson`, readable by the owner only. Each line has a sequence number starting at 1. When a log passes 20 MB or 30 days without use it may be removed and rebuilt from the engine's history under a new `log_epoch`.

**Secrets:** a log holds whatever the engine printed. It gets the same protection as Claude's own transcripts, and it is left out of backups unless the person includes it.

### 4.4 What is built

The host is `server::shared::session_host`, with Claude (`claude.rs`), OpenCode (`opencode.rs`, §5.2) and Codex (`codex.rs`, §5.3). What is said over a socket is its `socket.rs`, the same for both builds: `ikenga-server` carries it in `server/chat_ws.rs` and `server/rpc_sessions.rs`, the desktop app in `commands/sessions.rs`. It is off unless the personal setting `workspace.conversations` is on.

The view (§9) is `src/conversation/`: one renderer for the desktop pane and the phone, over `useSession`. Its places in the app are in `src/shell/conversations/`, `src/shell/panes/views/conversation-view.tsx` and `src/routes/remote/`. The looks are in [`design/`](design/README.md).

`bun run scripts/server/verify-sessions.ts` runs the real server and the real `claude`, or `opencode` or `codex` when it is named, against the scripted model: a reply, an approval, a denial, a question, an interrupt, a model change, a turn that finishes with nobody attached, a killed server and a clean stop; and an attachment read without asking, a picture, a file a command made, and a deleted conversation. For OpenCode and Codex it adds what §5.2 and §5.3 promise about permissions. Both scripts move a conversation to a real terminal and back (§8, `session-terminal.ts`), watching the processes all the while. `scripts/server/verify-sessions-desktop.ts` does the same for the desktop app in a virtual display, on Linux: its channel, approvals, attachments, a reloaded page, quitting and a crash.

The terminal hand-off (§8) is `session_host/terminal.rs` and `session.rs`, `src/conversation/terminal.tsx` and `src/shell/conversations/`.

Going on with another engine (§5.6) is `switch_engine` in `session_host/session.rs` and `session_host/handover.rs`; in the view, `src/conversation/switch-engine.tsx` and `engines.ts`.

Files (§6.6) are in `session_host/files.rs`, `server/session_files.rs` and `src/conversation/session-files.ts`.

Search (§6.7) is `session_host/search.rs`, which decides what is read and for whom, and `session_host/find.rs`, which decides what matches. In the app it is `src/shell/conversations/search.ts`, shown by ⌘K (`src/shell/search/`) and the phone's Chats. Going to a message is `goTo` in `src/conversation/session-store.ts`.

Differences from this document, all deliberate:

- **On the desktop**, the person at the computer may do everything, but not choose a looser mode while approvals are set to be answered on another device. Approvals go to paired phones through the relay the desktop's other asks use, for as long as the conversation waits; questions stay in the conversation. If the desktop's daemon restarts, the phone loses the ones open at that moment and the desktop keeps them.
- **Asks are recorded by the host itself** (`session_host/asks.rs`), not through `record_ask_for_thread`. A session has an owner and a folder, so it needs no per-socket attribution.
- **At the process limit** an idle session is parked to make room, so for a moment there can be one process more than the limit.
- **Antigravity can't be reached through `/ws/chat`** until its driver exists (step 5). `chi_run` still runs it.

The view leaves out, or does differently from the design:

- An edit shows line numbers only for a new file: the engine doesn't say where an edit is.
- `/` lists commands for Claude only, and not in a new conversation's first message (§5.9).
- A previewed file outside the server's file roots can't be shown, and says so.
- The viewer pane has no Previous and Next for a group of files; the viewer over a conversation has.
- The phone's menu is a dropdown, not a bottom sheet, and outbox drafts are counted there, not reviewed.

Not built yet:

- Moving the desktop's `claude/session.rs` onto the host. Until then there are two Claude implementations.
- The same verbs in `iyke` and the MCP server.
- Trimming a log at 20 MB or 30 days, and rebuilding one from Claude's transcript (`history`). A missing log says so in the conversation, and Claude still has the history.
- Showing what was said in a terminal (§8). The conversation says that a stretch happened there.

### 4.5 Starting ahead

A terminal has Claude running before anybody writes. A conversation started it with the message, and again after every pause, and the person waited for all of it: finding Claude (inside WSL also a look at WSL's network, which takes seconds), starting it, and up to 2 seconds that `claude --print` gives its MCP servers before the first answer. Measured on Linux with one slow MCP server, the first text came after 2.2 seconds, and after 0.06 with Claude started ahead. So the host starts it when a message is likely, not only when it comes:

- **`prepare`**, which a view sends once when it shows a conversation that can be written to, and when somebody writes after a break.
- **`session_create` with `ahead`**, once somebody writes the first message of a new one. That conversation has no row and is in no list until a device opens it or the message comes. After 10 minutes without either it is removed.

Starting ahead is never a reason for anything else to change. It takes a place only if one is free, writes no event, and doesn't move the conversation in the lists. It leaves out what can only be decided with a message: a shared key, and an account in a spending limit (or one where it isn't known yet whether there is a limit), except for the person's own sign-in. When it can't start, nobody is told: the message then says why. The process is parked like any other.

Codex and OpenCode start with the message, as before (`Driver::starts_ahead`).

## 5. Drivers

```rust
trait SessionDriver {
    fn capabilities(&self) -> DriverCaps;
    async fn start(&self, spec: StartSpec, out: EventSink) -> Result<ExternalId>;
    async fn resume(&self, id: &ExternalId, spec: StartSpec, out: EventSink) -> Result<()>;
    async fn prompt(&self, turn: Turn) -> Result<()>;
    async fn interrupt(&self) -> Result<()>;
    async fn answer_ask(&self, request: &str, decision: Decision) -> Result<()>;
    async fn answer_question(&self, request: &str, answers: Answers) -> Result<()>;
    async fn set_model(&self, model: &str) -> Result<()>;
    async fn set_mode(&self, mode: Mode) -> Result<()>;
    async fn history(&self, id: &ExternalId) -> Result<Vec<SessionEvent>>;
    async fn stop(&self) -> Result<()>;
}
```

`DriverCaps` tells the view what to show: approvals, "always allow", questions, streaming text, model change, mode change, images, history and opening in a terminal. A control the engine can't honour is absent, not disabled.

| Engine | Connection | Evidence | Release |
|---|---|---|---|
| Claude Code | `claude --print` with stream-json in and out, input kept open | Proven on 2.1.355, questions included | 1 |
| OpenCode | `opencode serve` (HTTP and server-sent events) | Built, on 1.19.6, questions included. `opencode acp` also works, but can't ask questions | 2 |
| Codex | `codex app-server` over stdio, with a hook in front of its tools | Built, on 0.179.0, questions included. Those need a feature flag that Codex calls "under development", and the command's help marks it experimental. Not on Windows itself yet | 3 |
| Pi, Antigravity | One process per turn, resumed by id (today's Chi commands) | Working today, text only | 3 |

**What "proven" means.** `bun run engine:probe` drives each real CLI through a whole conversation against a scripted model on the same machine. It needs no account and costs nothing. Results on 2026-12-22, on Linux:

| Check | Claude | OpenCode, HTTP | OpenCode, ACP | Codex |
|---|---|---|---|---|
| Text streams | yes | yes | yes | yes |
| Asks before a command, then runs it when allowed | yes | yes | yes | yes |
| Doesn't run a denied command; the turn carries on | yes | yes | yes | yes |
| Asks a question and uses the answer | yes | yes, with a setting | **no** | yes, with a setting |
| Stops within 50 ms of an interrupt, then takes another prompt | yes | yes | yes | yes |
| Honours an approval given 10 minutes late | yes | yes | yes | yes |
| Resumes with its history after the process is killed | yes | yes | yes | yes |

For OpenCode over HTTP and for Codex the probe also covers edits, pictures and subagents, and for Codex the hook of §5.3.

**What it doesn't prove:** how a real model behaves, sign-in, usage limits, macOS or Windows, or "always allow". For Claude, file edits and subagents aren't covered.

The recordings are in `src-tauri/src/server/shared/testdata/engine-wire/`. The drivers' tests replay `claude.ndjson`, `opencode-http.ndjson` and `codex.ndjson`.

### 5.1 Claude

- Move `Session`, `spawn_streaming` and the control messages into `server::shared`, replacing `AppHandle` with the event sink. The desktop calls the moved code, so there is one implementation.
- Spawn through `executor::current()`, so a multi-user server runs it as the right person.
- Add `--include-partial-messages`. Without it, text arrives a block at a time. The stream parser deliberately doesn't use these messages today (`stream_parser.rs:149`), so it needs work to merge partial text with the final message and not show it twice. The recording gives the key: both carry the same `message.id`, and the whole message arrives before `content_block_stop`.
- An interrupted turn ends with a `result` of `error_during_execution`. Show it as "Stopped", not as an error.
- A question arrives as a permission request for `AskUserQuestion`. The reply allows it, with `answers` added to `updatedInput`.
- Use `--replay-user-messages` to confirm a prompt was received.
- **Login:** run the person's own, unmodified `claude`, signed in by them. Ikenga never shows a Claude sign-in of its own and never reads, stores or forwards their credentials. Anthropic's [terms](https://code.claude.com/docs/en/legal-and-compliance) don't let third-party apps offer Claude.ai login or route requests through users' plans. Whether a hosted, multi-user server fits those terms should be confirmed with Anthropic before it is advertised.

### 5.2 OpenCode and other ACP engines

**Use `opencode serve` for OpenCode, not ACP.** The first draft had this the other way round. The probe changed it:

- Over ACP, OpenCode gives the model no question tool. Setting `OPENCODE_ENABLE_QUESTION_TOOL=1` turns it on, but the client is never told about the question and the turn hangs.
- Over HTTP the same setting works: `question.asked` arrives as an event and `POST /question/{id}/reply` answers it.

The server must listen on `127.0.0.1` only, on a random port, with a random `OPENCODE_SERVER_PASSWORD` for each process. Without the password it answers 401. On a multi-user server, other local users can reach that port, so the password is not optional.

**Who answers when it asks.** Left alone, OpenCode asks about almost nothing: its built-in rule allows everything, a project's `opencode.json` can switch off the rest, and rules set on a session don't reach the subagents it starts. So `session_host/opencode/` does this:

- Every process is told to ask about everything (`OPENCODE_PERMISSION`), behind the person's and the project's own rules, where the last match wins. An agent's own rules come later still. After the start, the driver reads every agent's rules; if one could act without asking, it starts again with that agent named, and refuses to run if that doesn't help.
- `policy.rs` then decides each request by the conversation's mode, so a change of mode counts at once and for subagents too:

| | Ask first | Accept edits | Plan only |
|---|---|---|---|
| Read and search in the project, and attachments | yes | yes | yes |
| Read outside it, or a file that holds keys | asks | asks | asks |
| Edit in the project | asks | yes | no |
| Edit outside it, or what decides what runs later (`.git`, `opencode.json`, …) | asks | asks | no |
| Commands, web pages, MCP tools | asks | asks | asks |

- What the person's own rules *deny* stays denied. What they *allow* is asked about all the same: from the outside, their rules and a project's can't be told apart.
- OpenCode asks more than once about one call (outside the project, then the edit). The first question shows the whole call, so its answer counts for the rest.

Not covered: a project's plugins and MCP servers start with OpenCode, as they do in a terminal. Approvals a person gave with "always" in OpenCode's own screen are OpenCode's to apply.

**Models.** OpenCode names its own (`provider/model`), so `session_models` runs `opencode models` in the project's folder when somebody opens the menu.

**In WSL** the driver passes its settings through `WSLENV` and reaches the server over WSL's localhost forwarding. This is written, not tested.

A generic ACP driver is still worth having for engines that offer nothing else. It is no longer needed for OpenCode, so it moves out of the first releases. When it is built, use protocol version 1 and the `agent-client-protocol` crate already in the repository (0.11).

### 5.3 Codex

One `codex app-server` for each conversation, JSON-RPC a line each, in `session_host/codex/`. Unknown notifications are ignored, and unknown *requests* are answered with an error so Codex isn't left waiting. "Allow once" is `accept` and "deny" is `decline`; nothing else is ever sent. `acceptForSession` lasts for a session, not a project, so it must not be labelled "Always for this project".

**Who answers when it asks.** Codex can be told to ask about everything (`approvalPolicy: "untrusted"`), but that isn't everything. On 0.179.0, against the real CLI:

| What was tried | What Codex does by itself |
|---|---|
| Any command, `ls` included | asks. Older versions ran a list of "trusted" commands without a word |
| A command a saved rule allows (`~/.codex/rules`, or a trusted project's `.codex/rules`) | **runs it** |
| An MCP tool whose settings say `approve`, or that says it only reads | **runs it** |
| `view_image`, any file on the computer | **opens it** |
| Anything, when a `PermissionRequest` hook the person trusted says yes | **runs it** |
| Typing into a program that is already running (`write_stdin`) | **types it**: one `bash` allowed is every command allowed |
| `approval_policy`, `sandbox_mode` and `approvals_reviewer` in the person's or the project's `config.toml` | ours count |
| A subagent, whatever its role's settings say | asks as its parent does |
| A command a rule forbids | refuses it, also after a yes |
| Starting a thread with a writable sandbox | **writes in the person's `config.toml` that the project is trusted**, and then loads the project's settings |
| Interrupting a turn | ends the turn, **and leaves its command running** |

So:

- **A hook asks Ikenga before every tool call** (`gate.rs`, `gate.sh`). It is a `PreToolUse` hook, which comes before all of the above, given to that one process on its command line: the person's files are not touched. It blocks when it fails. Codex runs a hook only when told its hash, so the driver asks for that and starts again, once for each version.
- `policy.rs` then decides by the conversation's mode, with the table of §5.2. Codex's own questions stay on behind it. They show more, such as which shell, so each is compared with what the person saw and asked again when it differs.
- **Codex reads and searches with commands**, so asking about each would be asking all the time. A command that can only look, at things in the project or the attachments, isn't asked about: `ls`, `cat`, `head`, `tail`, `wc`, `nl`, `pwd`, `sed -n 'N,Mp'`, `grep` and `rg` in files that are named, `rg --files` and `find`, with the options known to be harmless, alone or joined by `|`, `&&`, `||` and `;`. Anything a shell would act on (variables, wildcards, redirections) or that isn't recognised is asked about. So is searching a whole folder: `rg` leaves hidden files such as `.env` out, but a project's own `.ignore` can bring them back. `git` is not on the list: a repository's settings can make it run programs.
- While a call is held at the gate, Codex is told that the thread waits for something (`thread/increment_elicitation`). Otherwise a newer model's script gives up on the call after 30 seconds and the turn goes on, before anyone has picked up their phone.
- Programs get no terminal (`features.unified_exec_tty=false`), so they can't be typed into.
- A thread starts read-only, and each turn then has full access: what a person allows has to work, and nothing else runs. The sandbox is not what this relies on; it isn't there on every computer.
- Stopping interrupts the subagents as well, then ends the commands that turn left running. A turn is over when its subagents are.
- **It fails closed.** Codex doesn't start with a setting it doesn't know, so a version too old for these is refused. So is one whose organisation's rules overrule them. If Codex ever begins something the hook wasn't asked about, the process is ended.

What a person's own rules or hooks forbid stays forbidden. Because the hook comes first, they can be asked about a command that Codex then refuses.

Not covered: web searches run at OpenAI and aren't asked about; the `web_search` setting turns them off. A project the person trusted in Codex starts its MCP servers, as in a terminal.

**Questions.** `features.default_mode_request_user_input` turns the tool on. Codex calls it "under development", so it is optional: without it the conversation works and can't ask. `gpt-5.5` has to find the tool by searching, and newer models also have one that asks without waiting; that question is shown as text and answered with a message. Whether a real model finds and uses them is unverified.

**Newer models write scripts** that call the tools (`exec`), where older ones call them one by one. The calls inside a script come to the hook and to Codex's own questions one by one all the same. The checks cover both, and both of Codex's kinds of subagents.

**Models** come from the app-server's `model/list`. **Cost** isn't reported, only tokens.

**On Windows itself** the driver refuses to start: the hook is a shell script, and one for Windows would have to be written and tried there. In WSL it is written, not tested.

### 5.4 Not asking: Auto, and Skip all permissions

Added 2026-12-23 at the owner's request; until then bypass was never offered here.

**Auto** (`autoReview`; the id `auto` was taken by "Accept edits") is Claude's own auto mode, `--permission-mode auto`. Claude works without asking and a second model checks what is risky. It is Claude's only, and set like any other mode, from a phone as well. Against the real CLI (2.1.357):

- The check runs at Anthropic. Where it isn't reached (a gateway, another provider), Claude refuses what needs it and says why; that is shown (`engine_warning`). What it lets through and stops with a real account is untested.
- A model without it refuses the mode, and the conversation keeps the one it had.
- Questions to the person still come. So wide a removal as `rm -rf ~` is refused.

**Skip all permissions** (`bypassPermissions`) works with all three engines. **Ikenga answers, the engine isn't told.** Claude's own bypass has to be chosen when it starts, and Claude refuses it as root, which a server can be. So Claude runs in its default mode and `claude.rs` allows what it asks; for OpenCode and Codex `policy.rs` does. It counts at once, both ways.

- What the person's rules *deny* stays denied, with every engine.
- With Claude these are still asked, as in its own bypass: what the person's rules say to ask about, a plan to approve, its questions, and a removal that Claude lets only a person allow. The request says which it is. OpenCode and Codex don't, so there only their questions are left.
- In a terminal (§8) Claude gets its own bypass, except as root, where it asks.

**Who may turn it on.** In one conversation: `approve`, and not from a linked device: the desktop app, or somebody signed in on the server (`Surroundings::may_skip_everything`, `can.skip_everything`). Whoever finds a phone must not be able to switch off what protects from that. A phone that is signed in with the password, not linked, counts as signed in. Turning it off needs only `approve`.

- The view asks before it turns it on, says so above the message box for as long as it lasts, and has the way back there. The buttons are `personOnly`: an agent can't press them over the bridge.
- **It can be the usual** (§5.5), for conversations that a person starts at the computer.
- **It ends when another engine takes over** (§5.6), and with the process. After a restart the conversation asks first and says so (`asks_again`). The mode in `chi_cache` can be written by `db_exec`, so it is never taken from there.

### 5.5 How a new one starts: the settings

Added 2026-12-29 at the owner's request. Settings › Engines, "How Claude Code starts" (`engines.claude*`). They are the person's own: a project's file has no say, and a share isn't told. They count from the next start.

| Setting | For | Goes in as |
|---|---|---|
| `claudeModel` | conversations and Claude terminals where none is chosen | `--model`. An alias becomes the model it stands for when the conversation is made, which it then keeps. A past session resumed in a terminal keeps its own |
| `claudeEffort` | the same, unless the conversation has an effort of its own (§5.7) | `--effort`, read at each start |
| `claudeConversationMode` | the New conversation screen | the mode it is opened with, by Claude's own names (`acceptEdits` is our `auto`, `auto` our `autoReview`) |
| `claudeTerminalsAsk`, `claudeTerminalMode` | Claude terminals | `--dangerously-skip-permissions`, or `--permission-mode` if one is set |

**The mode is offered, not applied by the server.** `session_create` without a `mode` asks first, whatever is set. So what a program, an agent or the Companion starts asks first, and a person sees the mode before they start one.

**Skip all permissions as the usual** takes the confirmation of each conversation away, which §5.4 had. What is left in its place:

- Saving it asks once, in full, and only a person can press it. The server refuses it from a linked device, as it does in one conversation.
- The New conversation screen says so above the message box, with the way back beside it. Start, and Enter, are then a person's.
- On a linked device, or without `approve`, the screen asks first and says that the setting isn't used.
- It still ends with the process: after a restart an open conversation asks first.

### 5.6 Going on with another engine

Added 2026-12-29. Inside OpenCode a model of another provider was always one `set_model` away. This is for the rest: from Claude to Codex and back, say.

**No engine can read another's record of a conversation, so the new one is told.** The session's own log is what both sides share, and `handover.rs` writes from it:

- What people and engines said, word for word, answers to questions included.
- Each step as one line: what it was, and whether it failed or was refused. Attachments by name and path.
- Not the reasoning, and not what commands printed. That is long and often stale, and the files are there to be read again. The text says so.
- At most 96 KB, about 25,000 tokens, and 24 KB of any one message. The first message always goes along; then the newest that fit. How many were left out is said in the conversation.

It goes in front of the person's next message, never by itself: a switch starts nothing and costs nothing. A command for the engine (`/compact`) has to stand first, so then it waits for the message after. The log keeps only what the person wrote, with `told` on that message. The handover counts as delivered once the engine answers. If it never does, it goes along again.

**The engine that is left keeps its own record**, and Ikenga keeps its id, up to where it knows the conversation, and its running cost. Asked again, it resumes that record and is told only what it missed. Claude's record is not listed as a session of its own meanwhile, neither under Past sessions nor in the list of Claude's sessions, unless somebody goes on with it outside Ikenga.

**When.** Between turns. Not during one (`busy`), in a terminal, or in the archive. The engine's process ends first, so there are never two. Waiting messages stay and go to the new engine.

**The mode never gets looser.** Ask first, Accept edits and Plan only mean the same with every engine, because Ikenga enforces them, and go along. Auto and Skip all permissions don't: the conversation asks first again, and says so.

**Cost.** Each engine counts its own. `cost_usd` is the turn's, `cost_total_usd` the conversation's, whoever answered, and `cost_engine_usd` the engine's own where that differs.

**Monthly limits.** The meter follows the engine's own total, so a switch counts nothing twice and drops nothing, and all of it is the same person's and agent's. At a limit no engine starts a turn, so a switch is no way around it. An engine that takes a budget (`Driver::has_budget`, today only Claude) is also told what is left, and a share is set aside for it. For any other one the host only looks whether the limit is reached (`Say::Reserve`, `look_only`), so a turn of its can end past it. Who pays is asked again after a switch: Claude and Codex say so themselves, and a plan of one's own is in no limit. Anything unclear counts as charged. When a turn's cost isn't known and a limit is set, the conversation says so once for each engine (`cost_not_counted`).

**Who.** `dispatch`, like a prompt and a change of model. The view says which company gets the conversation, and what of it, before it goes to one that hasn't had it. That is the company the model's name stands for: an engine's own settings can send it elsewhere, so it says "normally".

**Opening a terminal** (§8) needs an engine that is up to date, as its own screen can't be told anything: after a switch, one message has to go first (`nothing_to_resume`).

**Limits**

- What an engine learned from long output isn't passed on. It has to look again.
- Whether somebody has the conversation open elsewhere (§8) is looked up for the engine that has it now, not for those that were left.

### 5.7 Effort

Added 2026-12-31 at the owner's request. How much the engine thinks can be chosen for one conversation, before it starts and at any time in it. The view shows it only for an engine whose capabilities list `efforts`.

| Engine | Offers | Goes in as |
|---|---|---|
| Claude | `low` to `max` | `--effort` at a start, `apply_flag_settings` with `effortLevel` while it runs. Counts from its next request, also within a turn |
| Codex | the same | `reasoning_effort` with each message; `model_reasoning_effort` in a terminal. What the model doesn't list is refused, with a notice |
| OpenCode | nothing | each model has names of its own for it, which aren't read yet |

- **`null` is the usual one**: for Claude what the settings say (§5.5), else what the model or the engine does by itself. Claude is then told the setting again, because taking the effort back also undoes `--effort`.
- It is kept in `chi_cache.effort` and checked against `efforts` when it is read, because it ends up on a command line.
- Each engine keeps its own when another takes over (§5.6).

### 5.8 Remote Control and Chrome

`/remote-control` (or `/rc`) and `/chrome` belong to Claude's own screen. Typed into a Claude that runs as it does here, both answer "isn't available in this environment". An app turns them on in another way, so the host takes these messages itself (`Driver::own_command`, `session_host/session/reach.rs`) and no turn comes of them. Checked on Claude Code 2.1.358.

| Typed | What the host does |
|---|---|
| `/remote-control [name]`, `/rc` | Sends the control request `remote_control`, and shows the address Claude answers with, or its reason for refusing. Again: turns it off |
| `/chrome`, `/chrome on`, `/chrome off` | Starts Claude again with `--chrome`, on the same conversation, and asks `get_chrome_dialog` what is still missing: a claude.ai plan, the extension, or the connection. During a turn it waits for the next one |

- **Remote Control** keeps the process: it isn't parked and doesn't give up its place, because somebody can write from elsewhere at any time. After a crash it is turned on again with the next message. It doesn't outlive Ikenga, a terminal, the archive or a change of engine.
- **What is written on the other device** comes back from Claude like an echo. Ikenga gives its own messages an id, so one with another id is shown as sent from Remote Control. A request answered there is withdrawn here.
- **Chrome** is remembered per conversation, in the log. Where nobody said anything, Claude's own "Enabled by default" counts (`claudeInChromeDefaultEnabled` in `~/.claude.json`), as in VS Code. What Claude does in the browser is asked about like any other tool.
- **Who.** Both need `approve`: one lets requests be answered on claude.ai, the other opens the person's browser. The view gets both in `reach`, which a share isn't told.
- **Not with a shared key.** Both need the person's own claude.ai sign-in.

**Not proven:** everything after the sign-in check. No account was used, so the shape of a successful `remote_control` answer, messages from the other device and a connected browser are from Claude's own SDK and documentation, not from a recording.

### 5.9 What can be typed after `/`

A typed `/compact` is a message like any other: Claude reads it as a command when it stands first. To offer them, the host asks a Claude that has just started (`initialize`), and takes its changes (`commands_changed`). That is before the first message where Claude starts ahead (§4.5). The list is Claude's own: its commands, and the skills, commands and plugins the person has. Only ones that work here are in it. `/remote-control` and `/chrome` are added (§5.8).

The view opens it for `/` at the start of a message. A name, another name for it or a part of it finds one. Enter or Tab writes it out, and Enter sends one that is written out. It isn't there yet for a new conversation's first message, nor for OpenCode and Codex.

## 6. Protocol

The path stays `/ws/chat/:id`. The current messages are replaced outright, because the only users are the unused client and `scripts/server/verify-live.ts`; both change in the same pull request. The desktop carries the same messages over a Tauri command and channel: `session_socket_open` (a channel for what the server says), `session_socket_send` and `session_socket_close`. Both ends run one shared implementation, so they can't drift apart.

### 6.1 Client to server

| Message | Fields | Needs |
|---|---|---|
| `attach` | `epoch?`, `after_seq` | `sessions` |
| `prompt` | `client_id`, `content[]` | `dispatch`; `approve` for `/remote-control` and `/chrome` (§5.8) |
| `unqueue` | `client_id` | `dispatch` |
| `release_queue` | | `dispatch` |
| `prepare` (§4.5) | | `dispatch` |
| `cancel` | | `dispatch` |
| `answer_question` | `request_id`, `answers` | `dispatch` |
| `set_model` | `model` | `dispatch` |
| `set_effort` | `effort`, one of the engine's `efforts`, or `null` for its usual one | `dispatch` |
| `switch_engine` | `engine`, `model?` (without: its default; for Claude the model it had in this conversation, else the usual one, §5.5) | `dispatch` |
| `set_mode` | `mode` | `approve` |

`client_id` makes a retry safe: a phone that reconnects and resends gets the first result, not a second turn.

**The queue is held after a stop, a failure or a server restart.** Those prompts were written for work that didn't finish, so a person decides whether they still run: `queued` carries `held` with the reason, and `release_queue` ("Send now") runs them. Sending any other prompt releases them too, and they follow when that turn finishes. The queue and its hold survive a server restart.

`set_mode` needs `approve` because a looser mode answers future asks in advance. `session_create` holds its `mode` to the same rule. Skipping all permissions needs more (§5.4).

**Security fix required in the same change:** `access::ws::frame_needs` gives any chat message it doesn't recognise *no* required permission. With today's two message types that is harmless. With new ones it would let a view-only device use them. Unknown types must require `dispatch`, and only `attach` may need less. An existing test asserts today's behaviour (`{}` allowed for a view-only device, `access/ws.rs:129`) and changes with it.

### 6.2 Server to client

| Message | Meaning |
|---|---|
| `hello` | Session, state, capabilities, `epoch`, first and last sequence number |
| `event` | `seq`, time and one event |
| `reset` | The epoch changed or the requested events are gone; clear and replay |
| `state` | New state, what the engine that has it now can do (`capabilities`), and who is the `controller`: `conversation` or `terminal`. While it is a terminal, `terminal` says which one, since when and opened by whom; a share isn't told that |
| `queued` | The current prompt queue and why it is held, if it is, each time either may have changed |
| `commands` | What the engine takes after `/` (§5.9), all of it, each time that changed. Not to a share |
| `ack` / `error` | Reply to one client message, with a stable code |

Field names are snake_case. `hello` also says what this device may do (`can`). An unknown or refused session answers `error` with `not_found` and closes with code 4404: don't reconnect. A session in someone else's account or outside the shared project looks exactly like one that doesn't exist. `src/lib/transport/chat-client.ts` has the types.

### 6.3 Events

Content uses ACP `SessionUpdate` shapes, already the project's cross-engine format: message text, reasoning, tool calls and their updates, plans, commands and usage. Ikenga adds:

- `turn_started` (`mode`: the permission mode it started in; `engine`), `turn_ended` (reason, duration, cost if known: §5.6)
- `prompt_queued`, `prompt_unqueued` (with why)
- `user_message` (text and attachments, with `client_id` and which device sent it; `told` when a handover went with it)
- `engine_changed` (`previous` and the new `engine`, `name` and `model`; `carried`: how many messages the next one will hand over, and how many don't fit; a sentence). The log also has `kept`, what another process could resume the engine left behind with. No device is sent that
- `ask_opened`, `ask_resolved` (the notification id, never a second copy of the ask; and who answered, by device name; `by.owner` is false when it was somebody the project is shared with). Logs from before 0.44 have neither `mode` nor `owner`
- `question_opened`, `question_resolved`
- `file` (§6.6)
- `terminal_opened`, `terminal_closed` (§8; a sentence, who did it, and `reason`: `exited`, `ended` from here, or `lost` when Ikenga stopped)
- `notice` (a `code` and a sentence: resumed, history missing, model changed or refused)
- `unsupported` (something the engine sent that the host doesn't know)

An unknown event shows as a collapsed "unsupported event" row. It is never dropped silently.

**Replay** reads the same log (`conversation_replay_page`, `_step`, `_after`, `_search`; `claude_sessions/replay/conversation.rs`): steps, one step in full, and finding a word. It opens the file itself and only to read, so it never repairs or creates a log. It is the owner's alone, although a share may read the conversation, and works whatever `workspace.conversations` says. What another agent did is told apart by `parentToolUseId`, which is the call that began it. `_after` gives what an edit made of a file, as far as the log has it: all of a new one, else the part that changed.

### 6.4 Catching up

1. The client keeps the last `epoch` and `seq` it drew.
2. On reconnect it sends both. The server replays from there, then continues live with no gap.
3. A device with nothing stored gets the most recent 200 events and loads older ones as the person scrolls up.
4. A slow device never delays the engine or other devices. If it falls too far behind, its socket is closed and it reconnects from its last `seq`.

### 6.5 Commands

`session_create` (`ahead`: §4.5), `session_models`, `session_get`, `session_list`, `session_rename`, `session_archive`, `session_delete` (§6.6), `session_events` (older pages), `session_search` (§6.7), `session_open_terminal`, `session_take_back`, `session_continue` (§8).

Each one needs the registry entry, permission grant, access requirement, typed wrapper and parity check described in `CLAUDE.md`. Following "CLI, MCP and GUI are equals", `iyke` and the MCP server get the same verbs.

### 6.6 Files

Viewing and attaching ship together, in step 3 (decided 2026-12-22).

**Attachments**

- Kept with the session in `<data-dir>/session-files/<session>/<attachment-id>/<name>`, readable by the owner only, outside the project, and deleted with the session (decided 2026-12-22). They are left out of backups, like the event log.
- `POST /api/sessions/<id>/attachments?name=<name>&mime=<mime>` with the file as the body answers `{ attachmentId, path, name, mime, size }`. It needs `dispatch`, is refused in a share, while app-locked and while conversations are switched off, and stops reading at 25 MB (`413`, `too_large`). The name is reduced to a safe file name; the type is checked against the content for images. Progress is the browser's upload progress.
- `DELETE /api/sessions/<id>/attachments/<attachment-id>` takes back one no message carries. One nobody sent within a day is removed.
- A prompt carries `{ "type": "attachment", "id" }` blocks, at most 10. An unknown id is refused with `unknown_attachment` and the prompt is not taken. The `user_message` event has the same blocks with `path`, `name`, `mime` and `size` filled in.
- **To the engine:** a PNG, JPEG, GIF or WebP goes as an image when `DriverCaps.images` is set and the file is within the engine's own limit (10 MB for Claude, which shrinks pictures itself). Everything else, and every file for an engine without images, goes as its path in the prompt. A picture's path goes with it, so the engine can also copy or convert it. The engine is allowed to read the session's own attachment folder and no other, so it doesn't ask each time.
- A share gets an attachment's name in place of its `path`, and only attachments that a message carries.
- iPhone photos (HEIC) are converted to JPEG by the device that sends them. One it can't convert is refused with a reason.

**Files the engine made** arrive as an event: `{ "type": "file", "path", "name", "mime", "size", "tool_call_id" }`. One is sent when a tool call finishes, for:

1. the file an edit or write changed; and
2. a picture, video, audio file or document (the types `src/viewer/` can show, but not source code) that a command's text or output names, that exists inside the session's folder, and that changed after the command started. At most 20 for each command.

Both paths are resolved first, so a link that leads out of the folder is not a file in it. Names are looked up from the session's folder, so a bare name printed by a command that first changed folder is missed. A file that was shown is not shown again in the same turn unless it changed. A share sees one only inside its project.

**Reading:** `GET /api/sessions/<id>/attachments/<attachment-id>[?inline=1]` for attachments, needing `sessions`, with the download route's rules for types and headers. A person in a share may read an attachment of a session they can see. Project files use the existing file routes. Previews show the file as it is now.

**Deleting:** `session_delete` removes the log, the row, the attachments and the session's notifications, after stopping an idle process. It needs `dispatch`, is refused in a share, and answers `busy` while a turn runs. The engine's own transcript stays, because Ikenga doesn't manage it. The view asks first.

### 6.7 Search

`session_search { query, next? }` answers `{ titles, found, next }`. It needs `sessions`, and works whatever `workspace.conversations` says, as reading does. While conversations are off, the app doesn't ask and shows nothing.

**What is searched:** conversation titles, what the person wrote and what the engine answered. Commands and their output, tool input, reasoning, a subagent's own words, questions and their answers, and file names are left out: they are long, and can hold secrets nobody meant to find. Archived conversations are included and marked. Claude sessions that only ran in a terminal are found by name, from `chi_list`, never by content. What was said while a conversation was open in a terminal (§8), or before it was continued from one, isn't in Ikenga's log, so it isn't found either.

**What matches:** every word, anywhere in one message or title, whatever its case. Accents count only when they were typed: "cafe" finds "café", "café" doesn't find "cafe". A message is put together from its streamed pieces first, so a match can span several events. One Latin letter on its own only looks at titles.

**There is no index.** The logs are read each time. Measured with 500 conversations of 961 MB in all, 20 of them near 20 MB, on 4 cores with an optimised build: 0.6 to 1.2 s for everything on the two threads used there, 1.3 to 2.3 s on one, and 2.3 s on one with nothing in the disk cache. The longest log takes about 0.1 s, and memory stays under 5 MB. A log that isn't copied can't outlive its conversation, get out of date, or be readable by anyone else.

**One call works for about 150 ms**, on at most half the cores, and finishes the logs it has begun. `next` goes on from there; null is the end. The app asks for the rest until it has 50 conversations, and a newer query simply stops asking for the older one. Conversations are read newest activity first; one that something happens in meanwhile is read at the end, so none is missed. At most two calls read at once for each account.

**`titles`** are all in the first answer. **`found`** has each conversation with its newest three matching messages: `seq` (where the match starts), `time`, `from` (`person` or `engine`) and `line`, the matching line in pieces with the words marked.

**Who finds what:** exactly what they could open. A share finds only conversations inside its project; the others are left out before anything is read, so neither the answer, the time it takes nor `next` tells that they exist. Each account's server has only its own logs. Nothing is answered while the account is locked. A deleted conversation is gone at once. Claude's own transcript of it stays on disk (§6.6), so its id and the time are kept in `chi-cache/deleted-claude-sessions`, readable by the owner only, and `chi_list` leaves it out. That goes for one that began in a terminal too. If the person goes on with that Claude session afterwards, it is listed again by name: hiding something in use would look like lost work. Going on means a record in the transcript dated more than 5 seconds after the deletion; the file being touched doesn't count. The conversation itself, and what was said in it, don't come back.

**Opening a result** shows the conversation at that message, with the words marked. When it is older than what is loaded, only the 200 events around it are fetched. More come as the person scrolls either way, and that part joins the newest messages when it reaches them. Until then "Jump to latest" goes back, sending a message does too, and a request in that part can't be answered, because its answer may lie further on.

## 7. Approvals and questions

1. The driver receives a request. The host records it under a new key, `permission:session:<session>:<request>`.
2. Existing code classifies it, routes it, sends the push and decides who may answer.
3. The conversation shows a card. The card, the inbox and the notification are the same row, so answering any one closes all three.
4. `permission_decide` calls the driver through a new resolver.

- **There is no 30-second limit here.** That limit belongs to the terminal hook (`GATE_HOLD_SECS`), where a stalled HTTP request is being held open. A live session waits for an answer.
- After 12 hours unanswered, the ask is denied, the session is parked and the view says why.
- Cancelling the turn, or the engine dying, closes its open asks.
- "Always for this project" appears only when the engine supports it at project level and this person may save the rule.
- **Questions** need text or choices, which `permission_decide` doesn't carry, so they use `answer_question`. They also raise a "needs you" notification. If two devices answer, the first wins and the second is told.

## 8. Moving between conversation and terminal

A conversation has one controller: the host, or the engine's own screen in a terminal. Two processes resuming one conversation could split or damage its history, so the two are never both in control.

**Open in terminal** (`session_open_terminal`)

- Allowed when no turn is running. An engine that has no id yet has nothing to resume, and Ikenga says so.
- The view asks first, because in a terminal the engine's own permission rules apply, not Ikenga's. For OpenCode it says that it runs commands and edits files without asking, unless the person changed that; for Codex, that it reads and runs commands without asking, but can't change files or use the network until it is allowed to.
- The host stops its engine, stores `in_terminal`, and only then opens a terminal running `claude --resume <id>`, `opencode --session <id>` or `codex resume <id>` in the conversation's folder. The terminal belongs to the host's process. Claude starts there in the mode the conversation had, and with the hooks every Claude terminal of Ikenga gets.
- Codex always starts there with a read-only sandbox, asking a person (`--sandbox read-only --ask-for-approval on-request`), whatever its settings or the conversation's mode say. Its own screen no longer offers "ask about everything", and Ikenga's hook isn't there, so reading and harmless commands go unasked: this is the strictest it takes. Commands a saved rule allows run as usual. `--no-daemon` keeps its background server from going on with the conversation after the terminal closes. On Windows itself it is refused, as the conversation is (§5.3).
- The conversation is then read-only on every device: no prompts, no change of model or mode, no archiving or deleting. It can still be renamed. It says where it is and who opened it.
- Asking again, from any device, gives the same terminal.
- Waiting messages stay held (§6.1). Nothing sends them until a person does, after the conversation is back.

**Back**

- When the engine in the terminal has exited, the conversation is back by itself. Nobody has to press anything. "Exited" means its processes are gone, not only the terminal: the installed command can be a script around the engine.
- Until then, "Continue here" (`session_take_back`) offers to end it. It is refused with `terminal_running` unless the person agreed (`end`). It gets 3 seconds to leave before it is killed.
- Closing the terminal's tab ends nothing. "Show terminal" brings it back.
- **What was said there isn't shown.** The engine has it, and uses it from the next message on. The log records that a stretch happened in a terminal. Importing it is left out: the engines store it differently, in files that are theirs to change, and a wrong import would be worse than none.

**When something goes wrong**

- *The server crashes or restarts while a terminal has it:* the terminal closes with it. The next server looks at the processes. If the engine is gone, the conversation is back. If it is still running, it stays `in_terminal` without a screen to show, until the engine exits or a person ends it. It is never ended silently.
- *It crashes in the middle of handing over:* `in_terminal` was stored first, so the next server looks before it starts anything.
- *The app or server is stopped:* it ends the engine in the terminal and says so in the conversation. On the desktop, these terminals live in the app, not in the daemon, so they end with it.
- *Somebody resumes the conversation by hand in another terminal:* before each message and each move, the host looks for other processes that have it: by their command line, and for Claude also in its own list of what is running (`~/.claude/sessions`). If there is one, the message is refused with `open_elsewhere` and the host stops its own engine, which has missed what was said there. A terminal opened through the host's own process (`pty_spawn`) is refused while the conversation is working or in a terminal.

**Limits of that last one.** It can't be seen when somebody resumes by hand *during* a turn, until the next message. Nor from Windows when it happens inside WSL, nor when OpenCode or Codex is switched to the conversation in its own menu. Most terminals of the desktop app run in its daemon, which doesn't know the app's conversations: there too it is noticed at the next message.

**Sessions started in a terminal** (`session_continue`)

- "Continue here" appears over a Claude terminal once Claude has exited in it, when its hooks reported the session id. The folder comes from Claude's own transcript of that id. Nothing is ever guessed from the folder.
- It is refused while any process still has the conversation. Asked twice, it gives the same conversation.
- OpenCode and Codex don't tell Ikenga which conversation their terminal has, so this isn't offered for them.
- Until the engine has exited, the existing dispatch bar still types into the terminal.

**Who may:** `dispatch`, as for opening any terminal. Never in a share, which sees that the conversation is in a terminal and nothing else. View-only devices see where it is.

**From a phone:** a paired phone has no terminal, so it doesn't offer to open one. It does show where the conversation is, and can bring it back: that is what someone away from their desk needs. It asks first, because it ends whatever the engine is doing there.

`DriverCaps.open_in_terminal` says whether an engine can do this. The view leaves it out for one that can't.

## 9. The view

One renderer, used by the desktop pane and the phone, in `src/conversation/`. It must not be imported from `src/shell/companion/`; that ban joins the conformance test.

### 9.1 Elements

| Element | Behaviour |
|---|---|
| Reply text | Markdown as it streams. Follows the bottom only if the person is already there; otherwise shows "Jump to latest" |
| Reasoning | Collapsed to one line |
| Tool calls | One line each: what, target, result. Consecutive ones group as "6 steps". Errors start open |
| File edits | A diff, with a link to the file |
| Commands | The command, then the last lines of output |
| Subagents | One nested row with its own steps |
| Artifacts | A card that opens in the viewer |
| Approval | The action in plain words, then the exact command or path, then the choices. Never collapsed |
| Question | Choices as buttons, plus free text |
| Turn end | Duration and cost, when known and permitted |
| Failure | What failed, and a way to continue |

### 9.2 Composer

- Send, stop, model and mode. The engine is a label; the menu beside it has its models, and the other engines with theirs (§5.6).
- While a turn runs, sending adds to a visible queue whose items can be removed.
- Drafts are kept per session on the device.
- `/` lists the engine's commands when the driver reports them; `@` finds project files.
- When the person can't send, the composer says why, using the existing `disabledReason` wording.

### 9.3 Desktop

A new pane view, `{ kind: 'conversation', sessionId }`, so it splits, pops out and restores like a terminal. It opens from a seat, the seat board, the Explorer's Sessions section, the command palette (by name, or at a message: §6.7) and a run in Automations. New sessions can start as a conversation or a terminal; the last choice is remembered.

### 9.4 Phone

`/remote` gets three tabs:

```
+-----------------------------+   +-----------------------------+
| Needs you  Chats  Projects  |   | <  Fix login redirect    :  |
+-----------------------------+   |    Claude · web-app         |
| Fix login redirect          |   +-----------------------------+
| Wants to run: bun test      |   | You                         |
| [Allow once]  [Deny]        |   | The redirect loops on ...   |
|                             |   |                             |
| Weekly report               |   | I found it in auth.ts ...   |
| Asks: which date range?     |   | > 6 steps                   |
| [Answer]                    |   | > auth.ts  +12 -4           |
|                             |   |                             |
| Nightly import     failed   |   | Wants to run: bun test      |
| [Open]                      |   | [Allow once]  [Deny]        |
|                             |   +-----------------------------+
|                    [+ New]  |   | Message Claude...    [Stop] |
+-----------------------------+   +-----------------------------+
```

- **Needs you:** approvals, questions, failed runs, outbox items. Empty is the good state and says so.
- **Chats:** every session across projects, newest activity first, with search (§6.7) and "New".
- **Projects:** for each, running sessions, recent artifacts, recent runs.
- A notification opens the exact session and card.
- A paired phone renders `RemoteClient` directly, without the router (`src/boot/primary.tsx`), and any other path is rewritten to `/remote`. The open session therefore lives in the query, `/remote?session=<id>`, and boot must preserve it.
- The composer stays above the keyboard, touch targets are at least 44 px, and Back returns to the list.
- Offline, text already loaded stays readable. A message written offline remains a draft and is never sent without the person pressing Send again.

The exact visual design needs its own pass against the design tokens. The sketch above fixes content and order, not looks.

### 9.5 Accessibility

WCAG 2.2 AA, as `PRODUCT.md` requires. Announce finished paragraphs, new asks and turn ends, not every streamed word. Every action works from the keyboard. Respect reduced motion.

## 10. Access and safety

| Device or person | Read | Send, stop, answer questions | Approve, change mode |
|---|---|---|---|
| View only | yes | no | no |
| View + dispatch | yes | yes, and move it to a terminal and back (§8) | no |
| Dispatch + approve, Full | yes | yes | yes, subject to ask routing |
| Someone in a share | as their role allows, without costs for Reviewers | **not in the first releases** | existing share rules |

**Shares are read-only at first.** A guest's prompt would run as the owner, on the owner's engine login and files. `chi_run` already refuses shares; `/ws/chat` currently allows prompts from a share that has `dispatch`. The new protocol refuses them until §12's third question is settled. Only sessions inside the shared project are visible.

**Treat model output as untrusted.** No raw HTML. Images from the web are not loaded automatically, because a crafted image address can leak conversation contents. Links show their real destination. Terminal control codes are stripped from command output.

**Limits (proposed):** 6 live processes per person, parking the longest idle first; 20 queued prompts per session; 256 KB per prompt before attachments; tool output shown up to 64 KB with the rest on request.

## 11. Delivery

| Step | Contents | Done when |
|---|---|---|
| **0. Phone fixes** | Longer terminal approval window, working notification taps, read-only Claude conversation, starting a run | Under way separately on `claude/phone-client-fixes`. Its event model and renderer become the start of `src/conversation/` |
| **1. Prove the engines** (done 2026-12-22) | A turn with an approval, a denial, a question, an interrupt and a resume, for Claude, OpenCode and Codex | Recordings are checked in and `engine:probe` covers each. §5 has the results |
| **2. Session host + Claude** (done 2026-12-22, §4.4) | §4, §6, §7, migration, permission fix, keep-alive | A turn started on one device finishes with no device attached, and another device replays all of it |
| **3. Conversation view** | §9 on desktop and phone, with Claude; files and attachments (§6.6); the host in the desktop app (built 2026-12-22) | The first-release scope in §1 works on a real phone over a real network |
| **4. OpenCode** (built 2026-12-22, §5.2) | HTTP driver | Same tests as Claude, driven by its recordings |
| **5. Codex, turn-based engines** (Codex built 2026-12-22, §5.3) | App-server driver; Pi and Antigravity with reduced controls | As above |
| **6. Terminal hand-off** (built 2026-12-22, §8) | §8, for Claude, OpenCode and Codex | No test can make both sides controllers |
| **7. Search** (built 2026-12-22, §6.7) | Search across sessions, by name and by what was said | A message far back is found from ⌘K and from the phone, opens where it was said, and nobody finds what they couldn't open |

Steps 2 and 3 ship behind a setting until step 3 is done.

### 11.1 Tests that must exist

- Disconnect mid-turn, reconnect: every event arrives once, in order.
- The same `client_id` sent twice starts one turn.
- Two devices attached: both see the same events; the first approval wins and the second gets a clear answer.
- A view-only device is refused for every message except `attach`, including invented types.
- One account can't see or attach to another's session, and can't tell that it exists.
- App lock during a turn: nothing leaks while locked; output arrives after.
- The engine is killed mid-turn: state is `interrupted`, asks are closed, and resume works.
- The idle timeout never fires during a turn or an open ask.
- A 10,000-event session opens on a phone without freezing.
- Recorded Claude partial messages never produce doubled text.
- After a switch the new engine gets the earlier conversation once, and one that is asked again gets only what it missed, also after a restart.
- A switch never leaves a looser mode than before.
- A search in a share, or in another account, answers about a conversation it may not see exactly as about one that doesn't exist.

## 12. Decisions

The first is settled. The rest are open; the plan follows the recommendation until someone says otherwise.

| # | Question | Recommendation |
|---|---|---|
| 1 | Accept the change to "No chat UI"? | **Accepted 2026-12-22** |
| 2 | Extend `chi_cache`, or add a sessions table? | Extend. Seats, lists and notifications already use it, and a second store is what failed before |
| 3 | May someone in a share send prompts? | Not at first. Revisit with separate engine logins per person |
| 4 | Which engine comes second? | OpenCode, over HTTP. It passed every check, questions included. Codex's interface is still marked experimental, and its questions depend on an unfinished flag |
| 5 | Is losing the current turn on a server restart acceptable at first? | Yes, if the view says so. Fixing it means hosting engines outside the server process |
