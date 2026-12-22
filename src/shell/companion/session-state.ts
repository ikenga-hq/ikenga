// The one reading of a session: does it need you, is it working, or is it
// quiet, and what is it about. The Chi sidebar, the seat board, the resting
// strip, the Companion and Home all show this, so they can't disagree.
//
// Three sources, in this order:
//   - what waits on you (`useNeedsYou`, the list the title row counts);
//   - what the agent's hooks report (`agent-activity`, live);
//   - the host's word: a conversation's own state, else the seat status, for
//     what no hook has reported in this window yet. An engine that reports nothing reads "open", never "working".
//
// ADR-021: state and the user's own words only, never what a model said.

import { useMemo } from 'react';
import { askOf, type NeedsYou, sessionOf, useNeedsYou } from '@/lib/queries/needs-you';
import type { NotificationRow, SeatView } from '@/lib/tauri-cmd';
import type { SessionRow } from '@/lib/transport/chat-client';
import { useNow } from '@/lib/use-now';
import { conversationTitle, STATE_WORD, useConversations } from '@/shell/conversations/store';
import { type AgentActivity, useAgentActivityStore } from '@/terminal/agent-activity';
import { NO_LOG, type SessionLog, useSessionLogStore } from '@/terminal/session-log';
import { type TerminalTab, useTerminalStore } from '@/terminal/session-store';
import { seatSessionRef } from './seat-model';
import type { UnseatedSession } from './seat-roster';

/** With no word from an agent for this long outside a tool, "working" is a
 *  guess: an interrupted turn never reports its end. */
export const QUIET_AFTER_MS = 10 * 60_000;

export type SessionDoing =
	/** `since` is `null` when only the host's word says so. */
	| { kind: 'working'; tool: string | null; since: number | null }
	/** Its turn is over: the prompt is yours. */
	| { kind: 'idle'; since: number | null }
	/** It was working and has gone silent. */
	| { kind: 'silent'; since: number }
	/** Open, and this engine doesn't say what it is doing. */
	| { kind: 'open' }
	| { kind: 'starting' }
	/** Nothing is running in it. */
	| { kind: 'over' };

export function doingOf(
	activity: AgentActivity | undefined,
	now: number,
	seat?: Pick<SeatView, 'status' | 'agent' | 'session'>
): SessionDoing {
	if (seat?.status === 'vacant') return { kind: 'over' };
	if (seat?.status === 'run') return { kind: 'working', tool: null, since: null };
	if (activity) {
		if (activity.state === 'ended') return { kind: 'over' };
		if (activity.state === 'idle') return { kind: 'idle', since: activity.since };
		if (!activity.tool && now - activity.heardAt > QUIET_AFTER_MS) {
			return { kind: 'silent', since: activity.heardAt };
		}
		return { kind: 'working', tool: activity.tool, since: activity.since };
	}
	if (seat?.status === 'idle') return { kind: 'idle', since: null };
	if (seat?.agent === 'starting') return { kind: 'starting' };
	// The host counts a Claude seat live only while a turn runs (§2.1).
	if (seat?.agent === 'live') return { kind: 'working', tool: null, since: null };
	return { kind: 'open' };
}

function conversationDoing({ state }: SessionRow): SessionDoing {
	if (state === 'running' || state === 'starting') {
		return { kind: 'working', tool: null, since: null };
	}
	return state === 'idle' ? { kind: 'idle', since: null } : { kind: 'open' };
}

/** "just now", "3 min", "2 h", "4 d". For a narrow column. */
export function shortly(ms: number): string {
	const min = Math.floor(ms / 60_000);
	if (min < 1) return 'just now';
	if (min < 60) return `${min} min`;
	const h = Math.floor(min / 60);
	return h < 24 ? `${h} h` : `${Math.floor(h / 24)} d`;
}

export type SessionGroup = 'needs' | 'working' | 'quiet';

export interface SessionState {
	group: SessionGroup;
	/** The one status word a row shows: "4 min", "failed", "ready", "ended". */
	word: string;
	/** The same, for someone who can't see the row's mark and colour. */
	spoken: string;
	/** Requests waiting on you, longest wait first. */
	requests: NotificationRow[];
	/** Its run ended badly and you haven't dismissed that. */
	failure: NotificationRow | null;
	doing: SessionDoing;
	/** What it is about: the request, the failure, else your last instruction. */
	task: string | null;
}

/** A tab title worth repeating: not the bare program or the seat's name. */
function titleOf(tab: TerminalTab | undefined, name: string): string | null {
	const title = tab?.title.trim();
	const dull = new Set([
		name,
		tab?.spec.cmd[0],
		tab?.spec.wrap?.engine,
		'claude',
		'shell',
		'Claude',
	]);
	return title && !dull.has(title) ? title : null;
}

/** What a session is about when nothing in it waits: your last instruction,
 *  else its title. */
export function taskOf(log: SessionLog | undefined, tab: TerminalTab | undefined, name: string) {
	return log?.prompt?.split('\n')[0]?.trim() || titleOf(tab, name);
}

export function readSession(from: {
	/** Its terminal id or run id; `null` for a seat that never had one. */
	ref: string | null;
	name: string;
	seat?: SeatView;
	/** An unseated session whose process is over. */
	over?: boolean;
	/** The conversation in it. The server owns it, so its state is the fact. */
	conversation?: SessionRow;
	needs: readonly NotificationRow[];
	activity: AgentActivity | undefined;
	log: SessionLog | undefined;
	tab: TerminalTab | undefined;
	now: number;
}): SessionState {
	const { ref, seat, conversation, needs, now } = from;
	const requests = ref ? needs.filter((r) => r.kind === 'permission' && sessionOf(r) === ref) : [];
	const failure =
		(ref &&
			needs.find(
				(r) => r.kind === 'run_failed' && (r.action as { runId?: unknown } | null)?.runId === ref
			)) ||
		null;
	const doing: SessionDoing = from.over
		? { kind: 'over' }
		: conversation
			? conversationDoing(conversation)
			: doingOf(from.activity, now, seat);
	const base = { requests, failure, doing };
	const oldest = requests[0];
	if (oldest) {
		const wait = shortly(now - oldest.createdAt);
		return {
			...base,
			group: 'needs',
			word: wait,
			spoken: `needs you, ${wait}`,
			task: askOf(oldest)?.text.split('\n')[0]?.trim() || oldest.title,
		};
	}
	if (failure) {
		return { ...base, group: 'needs', word: 'failed', spoken: 'failed', task: failure.title };
	}
	const task = conversation
		? conversationTitle(conversation)
		: taskOf(from.log, from.tab, from.name);
	if (conversation && doing.kind === 'open') {
		const word = STATE_WORD[conversation.state];
		// Its request can arrive a moment after its state.
		const group = conversation.state === 'needs_you' ? 'needs' : 'quiet';
		return { ...base, group, word, spoken: word, task };
	}
	if (doing.kind === 'working') {
		const time = doing.since == null ? null : shortly(now - doing.since);
		return {
			...base,
			group: 'working',
			word: time ?? 'working',
			spoken: time ? `working, ${time}` : 'working',
			task,
		};
	}
	const word = {
		idle: 'ready',
		silent: 'silent',
		open: 'open',
		starting: 'starting',
		over: 'ended',
	}[doing.kind];
	return { ...base, group: 'quiet', word, spoken: word, task };
}

export interface SessionStates {
	of: (key: string) => SessionState;
	needs: NeedsYou;
	/** What needs you and belongs to no session here: other projects, invites. */
	elsewhere: number;
	now: number;
}

/** The state as a word on its own, for a column that shows no duration. */
export function stateName(s: SessionState): string {
	if (s.requests.length > 0) return 'needs you';
	return s.group === 'working' ? 'working' : s.word;
}

/** Keys are `seat:<id>` and `session:<id>`, the rail's own. */
export function useSessionStates(roster: {
	seats: readonly SeatView[];
	unseated: readonly UnseatedSession[];
}): SessionStates {
	const needs = useNeedsYou();
	const now = useNow(10_000);
	const activity = useAgentActivityStore((s) => s.byTerminal);
	const logs = useSessionLogStore((s) => s.byTerminal);
	const tabs = useTerminalStore((s) => s.tabs);
	const { rows: conversations } = useConversations();
	const { seats, unseated } = roster;
	return useMemo(() => {
		const states = new Map<string, SessionState>();
		const read = (
			key: string,
			ref: string | null,
			name: string,
			more: { seat?: SeatView; over?: boolean; conversation?: SessionRow }
		) =>
			states.set(
				key,
				readSession({
					ref,
					name,
					needs: needs.rows,
					activity: ref ? activity[ref] : undefined,
					log: ref ? logs[ref] : undefined,
					tab: tabs.find((t) => t.id === ref),
					now,
					...more,
				})
			);
		for (const seat of seats)
			read(`seat:${seat.id}`, seatSessionRef(seat), `@${seat.name}`, {
				seat,
				conversation:
					seat.session?.kind === 'run'
						? conversations.find((c) => c.id === seatSessionRef(seat))
						: undefined,
			});
		for (const u of unseated) {
			read(`session:${u.id}`, u.id, u.title, {
				over: u.status !== 'running' && u.status !== 'spawning',
			});
		}
		const here = new Set<number>();
		for (const s of states.values()) {
			for (const r of s.requests) here.add(r.id);
			if (s.failure) here.add(s.failure.id);
		}
		return {
			of: (key: string) => states.get(key) ?? UNKNOWN,
			needs,
			elsewhere: needs.rows.filter((r) => !here.has(r.id)).length,
			now,
		};
	}, [seats, unseated, needs, activity, logs, tabs, now, conversations]);
}

const UNKNOWN: SessionState = readSession({
	ref: null,
	name: '',
	over: true,
	needs: [],
	activity: undefined,
	log: NO_LOG,
	tab: undefined,
	now: 0,
});

const GROUPS: readonly SessionGroup[] = ['needs', 'working', 'quiet'];

/**
 * Rows in the sidebar's order. Needs you: the longest wait first, failures
 * after requests. The other two keep the order they came in, so a row never
 * jumps under the pointer while agents work; ended ones go last.
 */
export function byUrgency<T extends { key: string }>(
	rows: readonly T[],
	of: (key: string) => SessionState
): { group: SessionGroup; rows: T[] }[] {
	const rank = (s: SessionState) =>
		s.group === 'needs'
			? (s.requests[0]?.createdAt ?? Number.MAX_SAFE_INTEGER)
			: s.doing.kind === 'over'
				? 1
				: 0;
	return GROUPS.map((group) => ({
		group,
		rows: rows
			.filter((r) => of(r.key).group === group)
			.map((r, i) => ({ r, i, rank: rank(of(r.key)) }))
			.sort((a, b) => a.rank - b.rank || a.i - b.i)
			.map((x) => x.r),
	}));
}
