// The steps of a session, from the entries of its record. Pure.

import type { ReplayAct, ReplayEntry } from '@/lib/tauri-cmd';

type Of<K extends ReplayEntry['kind']> = Extract<ReplayEntry, { kind: K }>;
export type Result = Of<'result'>;

/** An entry, and for a tool what came of it. */
export type Raw = Exclude<ReplayEntry, { kind: 'result' }> & { result?: Result };

export interface Step {
	/** Stays the same while the session goes on. */
	key: string;
	raw: Raw;
	/** Files that were read one after the other are one step. */
	reads: Raw[] | null;
}

/** A session's entries, as they come in. */
export class Entries {
	all: Raw[] = [];
	private byTool = new Map<string, number>();

	add(entries: readonly ReplayEntry[]): void {
		for (const e of entries) {
			if (e.kind !== 'result') {
				if (e.kind === 'tool' && e.id) this.byTool.set(e.id, this.all.length);
				this.all.push(e);
				continue;
			}
			const at = this.byTool.get(e.id);
			const tool = at === undefined ? undefined : this.all[at];
			// One whose beginning isn't in the record says nothing by itself.
			if (at !== undefined && tool) this.all[at] = { ...tool, result: e };
		}
	}
}

const keyOf = (r: Raw) => `${r.off}:${r.part}`;
const isRead = (r: Raw) =>
	r.kind === 'tool' && r.act === 'read' && (r.result === undefined || r.result.ok);

export function stepsOf(all: readonly Raw[]): Step[] {
	const steps: Step[] = [];
	for (const raw of all) {
		const last = steps[steps.length - 1];
		if (isRead(raw) && last && isRead(last.raw)) {
			last.reads ??= [last.raw];
			last.reads.push(raw);
		} else {
			steps.push({ key: keyOf(raw), raw, reads: null });
		}
	}
	return steps;
}

export const isFailed = (s: Step) => s.raw.result?.ok === false && !s.raw.result.denied;

export type Filter = 'all' | 'changes' | 'commands' | 'failed' | 'words';
export const FILTERS: { id: Filter; label: string }[] = [
	{ id: 'all', label: 'All steps' },
	{ id: 'changes', label: 'Changed files' },
	{ id: 'commands', label: 'Commands' },
	{ id: 'failed', label: 'Failed' },
	{ id: 'words', label: 'What was said' },
];

const actOf = (s: Step): ReplayAct | null => (s.raw.kind === 'tool' ? s.raw.act : null);

export function passes(s: Step, filter: Filter): boolean {
	switch (filter) {
		case 'all':
			return true;
		case 'changes':
			return actOf(s) === 'edit' || (s.raw.result?.files ?? 0) > 0;
		case 'commands':
			return actOf(s) === 'run';
		case 'failed':
			return isFailed(s);
		case 'words':
			return ['you', 'said', 'command'].includes(s.raw.kind);
	}
}

/** Whether one of `lines` of the record is this step’s. */
export function isIn(s: Step, lines: ReadonlySet<number>): boolean {
	return (s.reads ?? [s.raw]).some(
		(r) => lines.has(r.off) || (r.result !== undefined && lines.has(r.result.off))
	);
}

// ─── in words ────────────────────────────────────────────────────────────────

const nameOf = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** `path` from the folder the session works in. */
export function fromHere(path: string, cwd: string | null): string {
	if (!cwd) return path;
	const plain = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
	const [p, c] = [plain(path), plain(cwd)];
	return p.startsWith(`${c}/`) ? p.slice(c.length + 1) : path;
}

const firstLine = (text: string) => text.trim().split('\n', 1)[0] ?? '';

/** `mcp__github__get_issue` is `get issue` of `github`. */
function toolName(name: string): { name: string; of: string | null } {
	const [mcp, of, ...rest] = name.split('__');
	return mcp === 'mcp' && of && rest.length
		? { name: rest.join('__').replace(/_/g, ' '), of }
		: { name, of: null };
}

export function secondsOf(r: Raw): number | null {
	const [from, to] = [Date.parse(r.at ?? ''), Date.parse(r.result?.at ?? '')];
	return Number.isFinite(from) && Number.isFinite(to) ? Math.max(0, (to - from) / 1000) : null;
}

export function timeWords(seconds: number): string {
	if (seconds < 1) return 'less than a second';
	const s = Math.round(seconds);
	if (s < 60) return s === 1 ? '1 second' : `${s} seconds`;
	const m = Math.round(s / 60);
	return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

export interface Words {
	title: string;
	/** Below it. */
	sub: string;
	added: number;
	removed: number;
	/** It didn’t work, or wasn’t allowed. */
	bad: boolean;
}

function toolWords(r: Raw & { kind: 'tool' }, cwd: string | null): { title: string; sub: string } {
	const file = nameOf(r.target);
	const where = fromHere(r.target, cwd);
	switch (r.act) {
		case 'read':
			return { title: `Read ${file}`, sub: where };
		case 'edit':
			return { title: `${r.name === 'Write' ? 'Wrote' : 'Edited'} ${file}`, sub: where };
		case 'run':
			return { title: firstLine(r.target) || 'A command', sub: r.note };
		case 'search':
			return { title: `Looked for “${firstLine(r.target)}”`, sub: '' };
		case 'web':
			return {
				title: /^https?:/i.test(r.target)
					? `Read ${r.target}`
					: `Searched the web for “${firstLine(r.target)}”`,
				sub: '',
			};
		case 'agent':
			return { title: 'Had another agent work', sub: firstLine(r.target) };
		case 'other': {
			const { name, of } = toolName(r.name);
			return { title: of ? `${name}, ${of}` : `Used ${name}`, sub: firstLine(r.target) };
		}
	}
}

export function wordsOf(s: Step, cwd: string | null, live = false): Words {
	const none = { added: 0, removed: 0, bad: false };
	const r = s.raw;
	if (s.reads) {
		const names = [...new Set(s.reads.map((x) => (x.kind === 'tool' ? nameOf(x.target) : '')))];
		return { ...none, title: `Read ${s.reads.length} files`, sub: names.join(', ') };
	}
	switch (r.kind) {
		case 'you':
			return {
				...none,
				title: 'You',
				sub: firstLine(r.text) || (r.pictures === 1 ? 'A picture' : `${r.pictures} pictures`),
			};
		case 'command':
			return { ...none, title: `You used ${r.text}`, sub: '' };
		case 'said':
			return { ...none, title: r.done ? 'Finished' : 'Claude said', sub: firstLine(r.text) };
		case 'mark':
			return {
				...none,
				...{
					compacted: {
						title: 'The conversation was shortened',
						sub: 'For Claude. The steps before are still here.',
					},
					interrupted: { title: 'You stopped it', sub: '' },
					task: { title: 'Something in the background reported', sub: '' },
				}[r.what],
			};
		case 'other':
			return { ...none, title: 'Something this Ikenga doesn’t know', sub: r.name };
		case 'tool': {
			const { title, sub } = toolWords(r, cwd);
			const { result } = r;
			if (!result) return { ...none, title, sub: live ? 'Still running' : sub };
			const change = { added: result.added, removed: result.removed };
			if (result.denied) return { ...change, title: `Not allowed: ${title}`, sub, bad: true };
			if (!result.ok) {
				const exit = result.exit === null ? '' : `Exit ${result.exit}`;
				const why = [exit, result.why].filter(Boolean).join(', ');
				return { ...change, title: `${title} failed`, sub: why || sub, bad: true };
			}
			if (r.act !== 'run') return { ...change, title, sub, bad: false };
			const files = result.files === 1 ? '1 file changed' : `${result.files} files changed`;
			const took = secondsOf(r);
			const about = [sub, result.files > 0 && files, took !== null && took >= 1 && timeWords(took)];
			return { ...change, title, sub: about.filter(Boolean).join(', '), bad: false };
		}
	}
}

/** What a program printed, for reading: without colours and cursor moves, and of a line that was
 *  written over again and again only the last. */
export function printed(text: string, strip: (t: string) => string): string {
	return strip(text)
		.replace(/\r\n/g, '\n')
		.split('\n')
		.map((l) => l.replace(/\r+$/, '').split('\r').pop() ?? '')
		.join('\n');
}
