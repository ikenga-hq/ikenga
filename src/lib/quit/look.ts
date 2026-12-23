// What leaving the app would end, and what isn't saved. One rule, as for
// closing a tab: what can't be told is taken to be at work.

import { chiList, quitSchedules, sessionList, type TerminalDescriptor } from '@/lib/tauri-cmd';
import { type TerminalTab, useTerminalStore } from '@/terminal/session-store';
import {
	descriptorOf,
	type Listed,
	listTerminals,
	standingOf,
	terminalName,
} from '@/terminal/standing';
import { askOtherWindows, fileName, lostHere, unsavedHere } from './windows';

export type Kind = 'terminal' | 'conversation' | 'run' | 'schedule';

export interface AtWork {
	key: string;
	kind: Kind;
	name: string;
	/** An agent's terminal whose conversation can be continued afterwards. */
	continues?: boolean;
	/** The terminal it is, for its glyph. */
	tabId?: string;
	/** A tab shows it. */
	shown?: boolean;
}

export interface Around {
	running: AtWork[];
	/** File names, one for each edit. */
	unsaved: string[];
	/** Those of them that would be gone for good. */
	lost: string[];
	/** Something couldn't be read, so there may be more. */
	unsure: boolean;
}

export const isNothing = (a: Around): boolean =>
	a.running.length === 0 && a.unsaved.length === 0 && !a.unsure;

/** Whether `now` holds nothing that `then` didn't. */
export function isNoMore(now: Around, then: Around): boolean {
	const had = new Set(then.running.map((r) => r.key));
	const within = (names: string[], of: string[]) => {
		const left = [...of];
		return names.every((name) => {
			const at = left.indexOf(name);
			if (at >= 0) left.splice(at, 1);
			return at >= 0;
		});
	};
	return (
		now.running.every((r) => had.has(r.key)) &&
		within(now.unsaved, then.unsaved) &&
		within(now.lost, then.lost) &&
		(then.unsure || !now.unsure)
	);
}

const LOOK_MS = 4000;
const RUNS_READ = 200;
/** How a conversation is when nothing of it would be cut short. */
const AT_REST: ReadonlySet<string> = new Set(['idle', 'failed', 'interrupted', 'parked']);

export function terminalsAtWork(tabs: readonly TerminalTab[], listed: Listed | null): AtWork[] {
	const out: AtWork[] = [];
	const mine = new Set<TerminalDescriptor>();
	for (const tab of tabs) {
		const d = listed ? descriptorOf(tab, listed.list) : null;
		if (d) mine.add(d);
		// A conversation's terminal is told as the conversation it is.
		if (standingOf(tab, listed) !== 'busy') continue;
		out.push({
			key: `terminal:${tab.id}`,
			kind: 'terminal',
			name: terminalName(tab, listed),
			continues: Boolean(tab.claudeSessionId),
			tabId: tab.id,
			shown: !tab.closed,
		});
	}
	// Started without a tab: by an agent, or a seat.
	const hosted = new Set(tabs.filter((t) => t.spec.conversationId).map((t) => t.id));
	for (const d of listed?.list ?? []) {
		if (mine.has(d) || d.status !== 'running' || d.at_prompt === true) continue;
		if (hosted.has(d.terminal_id)) continue;
		out.push({
			key: `pty:${d.pty_id}`,
			kind: 'terminal',
			name: d.label ?? d.foreground_command?.name ?? 'A terminal',
		});
	}
	return out;
}

/** Everything, read now. Never rejects, and never takes long. */
export async function lookAround(): Promise<Around> {
	let unsure = false;
	const part = async <T>(read: Promise<T>, none: T): Promise<T> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const got = await Promise.race([
				read,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error('no answer')), LOOK_MS);
				}),
			]);
			return got ?? none;
		} catch (e) {
			console.warn('[quit] could not read everything', e);
			unsure = true;
			return none;
		} finally {
			clearTimeout(timer);
		}
	};
	const [listed, conversations, runs, schedules, others] = await Promise.all([
		part<Listed | null>(listTerminals(), null),
		part(sessionList({ limit: RUNS_READ }), []),
		part(chiList(null, RUNS_READ), []),
		part(quitSchedules(), []),
		part(askOtherWindows(false), { unsaved: [], lost: [], problems: [], silent: true }),
	]);
	if (listed && !listed.whole && !listed.daemonGone) unsure = true;
	if (others.silent) unsure = true;
	return {
		running: [
			...terminalsAtWork(useTerminalStore.getState().tabs, listed),
			...conversations
				.filter((c) => !AT_REST.has(c.state))
				.map(
					(c): AtWork => ({
						key: `conversation:${c.id}`,
						kind: 'conversation',
						name: c.title || 'A conversation',
					})
				),
			...runs
				// One with a process of its own goes on without Ikenga.
				.filter((r) => r.status === 'running' && r.pid == null)
				.map(
					(r): AtWork => ({
						key: `run:${r.run_id}`,
						kind: 'run',
						name: r.brief?.split('\n')[0] || `A run with ${r.engine_id}`,
					})
				),
			...schedules.map(
				(s): AtWork => ({
					key: `schedule:${s.pkg_id}:${s.cron_id}`,
					kind: 'schedule',
					name: s.cron_id,
				})
			),
		],
		unsaved: [...unsavedHere(), ...others.unsaved].map(fileName),
		lost: [...lostHere(), ...others.lost].map(fileName),
		unsure,
	};
}
