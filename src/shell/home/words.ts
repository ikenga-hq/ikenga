// Home's sentences. Pure, so each can be tested on its own.

import type { NeedsYou } from '@/lib/queries/needs-you';
import { formatRelativeTime } from '@/lib/relative-time';
import type { SessionDoing } from '@/shell/companion/session-state';
import type { OpenSession, PastSession } from './home-data';

const NUMBERS = [
	'No',
	'One',
	'Two',
	'Three',
	'Four',
	'Five',
	'Six',
	'Seven',
	'Eight',
	'Nine',
	'Ten',
];

/** "Three", "12". For the start of a sentence. */
export function countWord(n: number): string {
	return NUMBERS[n] ?? String(n);
}

export function headingFor({ count, state }: Pick<NeedsYou, 'count' | 'state'>): string {
	if (count > 0) return count === 1 ? 'One thing needs you' : `${countWord(count)} things need you`;
	if (state === 'loading') return 'Checking what needs you…';
	if (state === 'failed') return "Couldn't check what needs you";
	return 'Nothing needs you';
}

/** "3 min", "1 h 20 min", "2 days". */
export function lasting(ms: number): string {
	const min = Math.floor(ms / 60_000);
	if (min < 1) return 'less than a minute';
	if (min < 60) return `${min} min`;
	const h = Math.floor(min / 60);
	if (h < 24) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
	const d = Math.floor(h / 24);
	return d === 1 ? '1 day' : `${d} days`;
}

const TOOL_WORDS: Record<string, string> = {
	Bash: 'running a command',
	PowerShell: 'running a command',
	Edit: 'changing a file',
	MultiEdit: 'changing a file',
	NotebookEdit: 'changing a file',
	Write: 'writing a file',
	Read: 'reading files',
	Grep: 'searching files',
	Glob: 'searching files',
	WebFetch: 'reading a web page',
	WebSearch: 'searching the web',
	Task: 'running a helper agent',
	Agent: 'running a helper agent',
};

export function doingText(doing: SessionDoing, now: number): string {
	const time = 'since' in doing && doing.since != null ? ` · ${lasting(now - doing.since)}` : '';
	switch (doing.kind) {
		case 'working': {
			const what = doing.tool ? (TOOL_WORDS[doing.tool] ?? `using ${doing.tool}`) : 'working';
			return `${what}${time}`;
		}
		case 'idle':
			return `done, ready for your next instruction${time}`;
		case 'silent':
			return `no activity for ${lasting(now - doing.since)}`;
		case 'starting':
			return 'starting';
		case 'open':
			return 'open';
		case 'over':
			return 'ended';
	}
}

export function pastText(past: PastSession, now: number): string {
	return 'ended' in past.when
		? `ended ${formatRelativeTime(past.when.ended, now)}`
		: `started ${formatRelativeTime(past.when.started, now)}`;
}

/** The line under the heading: what else is going on, in a sentence or two. */
export function sublineFor(parts: {
	open: readonly OpenSession[];
	past: readonly PastSession[];
	next: { name: string; at: number } | null;
	now: number;
}): string | null {
	const { open, past, next, now } = parts;
	const out: string[] = [];
	const working = open.filter((s) => s.doing.kind === 'working').length;
	if (working > 0) {
		out.push(`${countWord(working)} ${working === 1 ? 'agent is' : 'agents are'} working.`);
	} else if (open.length > 0) {
		out.push(
			`${countWord(open.length)} ${open.length === 1 ? 'session is' : 'sessions are'} open.`
		);
	} else if (past[0] && 'ended' in past[0].when) {
		out.push(`The last session ended ${formatRelativeTime(past[0].when.ended, now)}.`);
	}
	if (next && next.at > now && next.at - now < 24 * 60 * 60_000) {
		const at = new Date(next.at);
		const day = at.getDate() === new Date(now).getDate() ? 'today' : 'tomorrow';
		const time = at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
		out.push(`${next.name} runs ${day} at ${time}.`);
	}
	return out.length > 0 ? out.join(' ') : null;
}
