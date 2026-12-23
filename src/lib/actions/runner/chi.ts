// WP-53 — the narrow Chi adapter the `chi` and `skill` run kinds code
// against (09-orchestration Mock contract 3):
//
//   send({ prompt, target })               → Promise<{ runId }>
//   invokeSkill({ skill, args, target })   → Promise<{ runId }>
//
// It sits on today's Companion dispatch path: `resolveTarget` decides WHERE
// the text goes (live PTY inject / `chi_resume` / `chi_run`) exactly as the
// dispatch bar does, and this adapter then makes the same host call — but
// keeps the result, because an action run (unlike the dispatch bar, ADR-021)
// returns its run id (DEC-63.3: "Dispatch to Chi" SENDS and returns a run
// id). `resolve-target.ts` internals are not touched; if #248
// (`feat/chi-openrouter-in-process`) lands first, only the bodies below
// rebind to its `chi_run` shape.
//
// A PTY inject has no Chi run behind it, so `runId` is `null` there
// (`via: 'pty'`). A PTY inject is a keystroke stream into a TUI — Claude
// Code's `!` bash mode runs a leading `!` line as a shell command with no
// permission prompt, and a wrap tab whose agent has exited is a plain shell
// (`claude-wrap.ts` falls back to `exec "${SHELL:-bash}" -i`) — so it is
// held to these rules (DEC-55):
//
// - Only a PERSONAL action may inject. A project or package (or any
//   non-personal) `chi` / `skill` runs headless only (`chi_run` /
//   `chi_resume`); an `active` target that resolves to a PTY is unavailable
//   to it (`no-target`).
// - Only into a CLAUDE agent terminal (a `wrap` spec with engine `claude`),
//   never a plain shell, and only while the store says its agent is live —
//   fail-closed (`isAgentLive`): a `SessionStart` id is recorded, no
//   `SessionEnd` / PTY exit since, PTY running. Other engines' wraps send no
//   liveness signal, so they are never injected into (`no-target`).
// - Not while that terminal shows a permission prompt — Claude's own
//   in-terminal `PermissionRequest` (tracked per tab by the store's hooks
//   listener) or a `PermissionRequest` card in the Companion queue: the inject's
//   trailing Enter would answer it (`permission-pending`).
// - The injected text comes with every C0 control character (bar tab)
//   stripped from each variable value before interpolation (`ptyPrompt`,
//   built by the runner with `ptySafeVariables`), and a text whose first
//   non-space character is `!`, or with a line starting (after spaces) with
//   `!`, is refused (`bang-prompt`).
//
// A `seat` target (G-SEATS §9.1, WP-66) — an action's `target: "seat"` with
// a `seat` name, or an `active` target while the Companion targets a seat —
// resolves with `seats_resolve` (client `ui`, never `takeover`, never
// `claimResume`), and the guards above apply to the route it returns: a `pty`
// route gets every DEC-55 rule (so an `agent: 'unreported'` terminal is
// refused), a vacant seat resumes headless on path H (`seats_resume`,
// `fallback: 'fresh'`) — which project and package actions may use — and a
// busy run queues (§4.5).
//
// The manifest `dispatch` kind and built-in "Hand to Chi" stay fill-only
// and never come through here.

import {
	chiResume,
	chiRun,
	type ChiRunResult,
	type SeatActor,
	type SeatAddress,
	type SeatRoute,
	seatsQueue,
	seatsResolve,
	seatsResume,
} from '@/lib/tauri-cmd';
import { ensureSeatsLiveSync, invalidateSeats, seatErrorOf, UI_SEAT_CLIENT } from '@/lib/queries/seats';
import { useShellStore, type CompanionTarget } from '@/lib/shell/shell-store';
import { useCompanionStore } from '@/shell/companion/companion-store';
import { resolveTarget } from '@/shell/companion/resolve-target';
import { useTerminalStore } from '@/terminal/session-store';
import type { ActionsScope, ChiTarget } from '../types';
import type { RunVariables } from './interpolate';

/** Where a runnable action comes from: a personal / project actions file,
 *  or a package's skill actions (package content — never DEC-55-gated,
 *  never PTY-injected). */
export type RunScope = ActionsScope | 'package';

export interface ChiSendRequest {
	/** Final text (already interpolated, raw — §8.2); what a headless run gets. */
	prompt: string;
	/** The same template interpolated with `ptySafeVariables` — what a PTY
	 *  inject types. Default: `prompt` (a text with no variables). */
	ptyPrompt?: string;
	target: ChiTarget;
	/** Required iff `target === 'engine'`. */
	engineId?: string;
	/** Required iff `target === 'seat'`: `<name>` or `<project>/<name>`. */
	seat?: string;
	/** The project a bare seat name resolves in: a project action's own
	 *  project. Default: the active project. */
	projectId?: string | null;
	/** Where the action is defined. Only `personal` may inject into a PTY. */
	scope: RunScope;
}

export interface ChiSkillRequest {
	skill: string;
	/** Free text after the skill invocation; optional. */
	args?: string;
	target: ChiTarget;
	engineId?: string;
	seat?: string;
	projectId?: string | null;
	scope: RunScope;
}

export interface ChiSendResult {
	/** The Chi run id; `null` when the text was injected into a live PTY. */
	runId: string | null;
	via: 'chi-run' | 'chi-resume' | 'pty';
}

/** Nothing to send to — the typed reason the runner reports. `no-seat`:
 *  the seat is unknown; `seat-held`: another client holds it, or took it
 *  over from this one (G-SEATS §5, §9.1). */
export type ChiUnavailableReason =
	| 'no-engine'
	| 'no-target'
	| 'bang-prompt'
	| 'permission-pending'
	| 'no-seat'
	| 'seat-held';

export class ChiUnavailableError extends Error {
	readonly reason: ChiUnavailableReason;

	constructor(reason: ChiUnavailableReason, message: string) {
		super(message);
		this.name = 'ChiUnavailableError';
		this.reason = reason;
	}
}

/** Maps an action's `target` onto the Companion's target shape. */
export function companionTargetFor(target: ChiTarget, engineId?: string): CompanionTarget {
	switch (target) {
		case 'active':
			return useShellStore.getState().companion.activeTarget;
		case 'new':
			return { kind: 'new', engine_id: null };
		case 'engine':
			if (!engineId) throw new ChiUnavailableError('no-target', 'A `chi` run with target "engine" needs an engineId');
			return { kind: 'new', engine_id: engineId };
		case 'seat':
			// A seat is addressed by name; `send` resolves it through
			// `seats_resolve`, never through a Companion target.
			throw new ChiUnavailableError('no-seat', 'A `chi` run with target "seat" is resolved by name, not mapped');
	}
}

/** Whether terminal `sessionId` runs an agent TUI (a `wrap` spec) rather
 *  than a shell. Mirrors `resolve-target.ts`'s (unexported) check. */
export function isAgentTerminal(sessionId: string): boolean {
	const tab = useTerminalStore.getState().tabs.find((t) => t.id === sessionId);
	return Boolean(tab?.spec.wrap);
}

/**
 * Whether the Claude agent in wrap tab `sessionId` is live — fail-closed.
 * True only when the tab is a Claude wrap, its `SessionStart` id is
 * recorded (`typeof claudeSessionId === 'string'`), the store marks the
 * agent live (set on `SessionStart`, cleared on `SessionEnd`, PTY exit and
 * restart; never restored from disk) and the PTY is running. A never-started
 * agent (`undefined` id), a stale id after an exit, or a restored tab all
 * read not-live.
 */
export function isAgentLive(sessionId: string): boolean {
	const tab = useTerminalStore.getState().tabs.find((t) => t.id === sessionId);
	const wrap = tab?.spec.wrap;
	if (!tab || !wrap || (wrap.engine ?? 'claude') !== 'claude') return false;
	return typeof tab.claudeSessionId === 'string' && tab.agentLive === true && tab.status === 'running';
}

/** Whether wrap tab `sessionId` runs an engine other than Claude — no
 *  liveness signal, so never injectable. */
export function isNonClaudeAgent(sessionId: string): boolean {
	const wrap = useTerminalStore.getState().tabs.find((t) => t.id === sessionId)?.spec.wrap;
	return Boolean(wrap) && (wrap?.engine ?? 'claude') !== 'claude';
}

/** Whether terminal `sessionId` shows a permission prompt — fail-closed,
 *  either source counts:
 *  - the store's per-tab `permissionPending` (the store-level hooks
 *    listener): Claude Code's own `PermissionRequest`. One that only the
 *    terminal can answer has no `request_id`, so it never reaches the
 *    Companion queue;
 *  - a pending card in the Companion's queue (asks the app can answer). A
 *    pending card with no terminal id could be this one, so it counts too. */
export function hasPendingPermission(sessionId: string): boolean {
	const tab = useTerminalStore.getState().tabs.find((t) => t.id === sessionId);
	if (tab?.permissionPending === true) return true;
	return useCompanionStore
		.getState()
		.permissions.some((p) => p.status === 'pending' && (p.sessionId === undefined || p.sessionId === sessionId));
}

/** C0 controls except tab (CR and LF included), plus DEL and C1. */
function isPtyControl(code: number): boolean {
	return (code < 0x20 && code !== 0x09) || (code >= 0x7f && code <= 0x9f);
}

/** A value made safe to type into a TUI (what a PTY inject strips from each
 *  variable value): a run of line breaks becomes one space, every other
 *  control character is dropped. */
export function stripPtyControls(value: string): string {
	let out = '';
	for (const ch of value.replace(/[\r\n]+/g, ' ')) {
		if (!isPtyControl(ch.codePointAt(0) ?? 0)) out += ch;
	}
	return out;
}

/** Every value through `stripPtyControls` — the set a `ptyPrompt` is
 *  interpolated with (before interpolation, so the template's own line
 *  breaks survive and are still checked by `isBangPrompt`). */
export function ptySafeVariables(values: RunVariables): RunVariables {
	const out = { ...values };
	for (const name of Object.keys(out) as (keyof RunVariables)[]) out[name] = stripPtyControls(out[name]);
	return out;
}

/** Claude Code bash mode: a line whose first non-space character is `!`. */
const BANG_RE = /(^\s*|[\r\n][ \t]*)!/;

export function isBangPrompt(text: string): boolean {
	return BANG_RE.test(text);
}

export const PTY_SCOPE_REASON =
	'Only a personal action types into a terminal — a project or package action runs headless. Set its target to "new" or "engine", or pick a headless Companion target.';

export const AGENT_NOT_LIVE_REASON =
	'The agent in that terminal is not running (not started yet, or exited — the tab may be a plain shell now). Pick an agent session or a new run.';

export const NON_CLAUDE_AGENT_REASON =
	'That terminal runs an agent other than Claude Code, which reports no liveness — an action never types into it. Pick a Claude session or a new run.';

export const PERMISSION_PENDING_REASON =
	'That terminal is waiting on a permission request — typing into it now would answer it. Decide the request, or send the agent a message, first.';

export const BANG_PROMPT_REASON =
	'The prompt starts a line with "!", which the agent runs as a shell command — refused.';

export const PLAIN_TERMINAL_REASON =
	'The Companion target is a plain terminal — an action only dispatches to an agent. Pick an agent session or a new run.';

function settled(result: ChiRunResult): string {
	if (result.status === 'failed' && result.error) throw new Error(result.error);
	return result.run_id;
}

/**
 * The DEC-55 PTY guards (module note) for an inject into terminal
 * `sessionId`: personal only, a live Claude agent terminal only, no pending
 * permission, no `!` line. Returns the text to type.
 */
function guardPtyInject(request: ChiSendRequest, sessionId: string | null): string {
	if (request.scope !== 'personal') throw new ChiUnavailableError('no-target', PTY_SCOPE_REASON);
	if (sessionId === null || !isAgentTerminal(sessionId)) {
		throw new ChiUnavailableError('no-target', PLAIN_TERMINAL_REASON);
	}
	if (isNonClaudeAgent(sessionId)) throw new ChiUnavailableError('no-target', NON_CLAUDE_AGENT_REASON);
	if (!isAgentLive(sessionId)) throw new ChiUnavailableError('no-target', AGENT_NOT_LIVE_REASON);
	if (hasPendingPermission(sessionId)) {
		throw new ChiUnavailableError('permission-pending', PERMISSION_PENDING_REASON);
	}
	const text = request.ptyPrompt ?? request.prompt;
	if (isBangPrompt(text)) throw new ChiUnavailableError('bang-prompt', BANG_PROMPT_REASON);
	return text;
}

export const NO_SEAT_REASON = 'That seat does not exist in this project.';

export const SEAT_HELD_REASON =
	'Another client holds that seat — an action never takes over. Release it, or take it over from the Companion.';

/** §9.1: a bare name resolves in the action's project (a project action)
 *  or the active one; `<project>/<name>` is used as written. */
export function seatAddressFor(seat: string, projectId?: string | null): SeatAddress {
	const trimmed = seat.trim();
	if (trimmed.includes('/')) return { address: trimmed };
	const project = projectId ?? useShellStore.getState().activeProject.id;
	return { address: project ? `${project}/${trimmed}` : trimmed };
}

/** A `seats_*` rejection as the runner's typed refusal (§9.1). */
function seatUnavailable(err: unknown): unknown {
	const seatErr = seatErrorOf(err);
	if (!seatErr) return err;
	switch (seatErr.code) {
		case 'seat_not_found':
		case 'invalid_address':
			return new ChiUnavailableError('no-seat', NO_SEAT_REASON);
		case 'seat_held':
		case 'seat_taken_over':
			return new ChiUnavailableError('seat-held', `${SEAT_HELD_REASON} (${seatErr.message})`);
		case 'agent_not_live':
			return new ChiUnavailableError('no-target', AGENT_NOT_LIVE_REASON);
		default:
			return new Error(seatErr.message);
	}
}

/**
 * §9.1 runner resolution: `seats_resolve` (client `ui`, no takeover, no
 * claim), then the fail-closed guards on the route. A `seat_not_vacant` /
 * `seat_resuming` race resolves once more.
 */
async function sendToSeat(request: ChiSendRequest, seat: SeatAddress, retried = false): Promise<ChiSendResult> {
	const actor: SeatActor = { client: UI_SEAT_CLIENT };
	let route: SeatRoute;
	try {
		route = await seatsResolve(seat, actor);
	} catch (err) {
		throw seatUnavailable(err);
	}
	try {
		switch (route.route) {
			case 'pty': {
				// Every DEC-55 guard, exactly as an `active` target on a PTY; an
				// `agent: 'unreported'` route is a non-Claude agent — refused.
				const text = guardPtyInject(request, route.terminal_id);
				if (route.agent !== 'live') throw new ChiUnavailableError('no-target', NON_CLAUDE_AGENT_REASON);
				const inject = resolveTarget({ kind: 'session', session_id: route.terminal_id });
				if (inject.kind !== 'pty') throw new ChiUnavailableError('no-target', AGENT_NOT_LIVE_REASON);
				await inject.send(text, undefined, { byItself: true });
				return { runId: null, via: 'pty' };
			}
			case 'chi-resume': {
				if (route.busy) {
					// §4.5: never `chi_resume` over a turn in flight — queue. E-4:
					// subscribe first, so a dropped text is never silent.
					ensureSeatsLiveSync();
					await seatsQueue(route.seat.id, request.prompt, actor);
					return { runId: route.run_id, via: 'chi-resume' };
				}
				return { runId: settled(await chiResume(route.run_id, request.prompt)), via: 'chi-resume' };
			}
			case 'vacant': {
				// Path H (headless): resume, or start fresh when it can't (§6.2).
				const result = await seatsResume(route.seat.id, request.prompt, actor, { fallback: 'fresh' });
				return { runId: result.run_id, via: result.outcome === 'resumed' ? 'chi-resume' : 'chi-run' };
			}
		}
	} catch (err) {
		const code = seatErrorOf(err)?.code;
		if ((code === 'seat_not_vacant' || code === 'seat_resuming') && !retried) {
			return sendToSeat(request, seat, true);
		}
		throw seatUnavailable(err);
	} finally {
		// The roster re-reads after this write even where no `seats://changed`
		// arrives (a browser session has no event channel yet).
		void invalidateSeats(route.seat.project_id);
	}
}

/** Sends `prompt` to the resolved Chi target and returns the run id. */
export async function send(request: ChiSendRequest): Promise<ChiSendResult> {
	if (request.target === 'seat') {
		if (!request.seat?.trim()) {
			throw new ChiUnavailableError('no-seat', 'A `chi` run with target "seat" needs a seat name');
		}
		return sendToSeat(request, seatAddressFor(request.seat, request.projectId));
	}
	const target = companionTargetFor(request.target, request.engineId);
	if (target.kind === 'seat') return sendToSeat(request, { seatId: target.seat_id });
	const resolved = resolveTarget(target);
	switch (resolved.kind) {
		case 'none':
			throw new ChiUnavailableError('no-engine', resolved.disabledReason ?? 'No Chi target is available');
		case 'seat':
			// Unreachable: a seat target went to `sendToSeat` above.
			throw new ChiUnavailableError('no-seat', NO_SEAT_REASON);
		case 'pty': {
			// DEC-55 (module note). The dispatch path's own PTY write (context
			// line omitted: the action's template is the whole message).
			const text = guardPtyInject(request, target.kind === 'session' ? target.session_id : null);
			await resolved.send(text, undefined, { byItself: true });
			return { runId: null, via: 'pty' };
		}
		case 'chi-resume': {
			if (target.kind !== 'session') throw new ChiUnavailableError('no-target', 'No session to resume');
			return { runId: settled(await chiResume(target.session_id, request.prompt)), via: 'chi-resume' };
		}
		case 'chi-run': {
			const engineId = resolved.engineId;
			if (!engineId) throw new ChiUnavailableError('no-engine', 'No engine installed — open Ngwa → Store');
			const cwd = useShellStore.getState().activeProject.root_path;
			const result = await chiRun({
				engineId,
				prompt: request.prompt,
				...(cwd ? { cwd } : {}),
				persistent: target.kind === 'persistent',
			});
			return { runId: settled(result), via: 'chi-run' };
		}
	}
}

/** Skill names this adapter will put into a prompt (no whitespace / newlines). */
export const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/**
 * The prompt that invokes a skill: its slash invocation, the form the
 * Claude Code engine (the default) resolves to an installed skill, followed
 * by optional arguments.
 */
export function skillPrompt(skill: string, args?: string): string {
	const tail = args?.trim();
	return tail ? `/${skill} ${tail}` : `/${skill}`;
}

/** A Chi dispatch invoking `skill`; returns the run id. */
export async function invokeSkill(request: ChiSkillRequest): Promise<ChiSendResult> {
	if (!SKILL_NAME_RE.test(request.skill)) {
		throw new ChiUnavailableError('no-target', `“${request.skill}” is not a valid skill name`);
	}
	const prompt = skillPrompt(request.skill, request.args);
	return send({
		prompt,
		// `args` is free text: it gets the same PTY treatment as a value.
		ptyPrompt: skillPrompt(request.skill, request.args === undefined ? undefined : stripPtyControls(request.args)),
		target: request.target,
		...(request.engineId ? { engineId: request.engineId } : {}),
		...(request.seat ? { seat: request.seat } : {}),
		...(request.projectId !== undefined ? { projectId: request.projectId } : {}),
		scope: request.scope,
	});
}
