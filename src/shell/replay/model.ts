// The steps of a session, from the entries of its record. Pure.

import type { ReplayAct, ReplayBy, ReplayEntry } from '@/lib/tauri-cmd';
import { modeName, SKIP } from '@/conversation/modes';
import { exactText, plainOutput } from '@/conversation/text';

import { fileKey } from './place';

type Of<K extends ReplayEntry['kind']> = Extract<ReplayEntry, { kind: K }>;
export type Result = Of<'result'>;

type At = Pick<ReplayEntry, 'off' | 'part' | 'at'>;
export type Answer = Of<'answered'>;
export type Asked = At & { kind: 'asked'; name: string; tool: Tool | null; answer?: Answer };

export type Tool = Of<'tool'> & {
	added?: number;
	removed?: number;
	/** What the engine may do without asking just then, if the log says so. */
	mode?: string | null;
	/** Only of a conversation: whether anybody was asked. */
	asked?: Asked | 'nobody';
	/** Another agent's: what it does isn't shown, only what it asks. */
	parent?: string | null;
};

/** An entry, and for a tool what came of it. */
export type Raw = (
	| (Of<'you'> & { by?: ReplayBy | null; files?: number })
	| Of<'command' | 'mark' | 'other' | 'ended' | 'mode' | 'notice'>
	/** `pieces`: where each piece of it is. */
	| (Of<'said'> & { message?: string | null; pieces?: number[] })
	| Tool
	| Asked
	| (At & { kind: 'question'; text: string; answer?: Answer })
	| (Of<'terminal'> & { back?: Of<'back'> })
) & { result?: Result };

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
	/** Of all of it, as the last turn that said so has it. */
	cost: number | null = null;
	/** Where each tool is in `all`; those of other agents aren't in there. */
	private tools = new Map<string, number>();
	private others = new Map<string, Tool>();
	private requests = new Map<string, number>();
	private mode: string | null = null;
	/** The message that goes on with its next piece. */
	private open = -1;

	/** `agent`: only what that one did, by the call that began it. */
	constructor(private readonly agent: string | null = null) {}

	add(entries: readonly ReplayEntry[]): void {
		for (const e of entries) this.one(e);
	}

	private put(raw: Raw): number {
		this.open = -1;
		return this.all.push(raw) - 1;
	}

	private change<T extends Raw>(at: number | undefined, how: (raw: T) => Raw): void {
		const raw = at === undefined ? undefined : this.all[at];
		if (at !== undefined && raw) this.all[at] = how(raw as T);
	}

	/** Of what an agent did, only that: the log has the rest between it. */
	private isOthers(e: ReplayEntry): boolean {
		if (e.kind === 'piece') return (e.parent ?? null) !== this.agent;
		if (this.agent === null) return false;
		if (e.kind === 'call') return e.parent !== this.agent;
		if (e.kind === 'asked') return !this.tools.has(e.call);
		return !['turn', 'mode', 'given', 'result', 'answered'].includes(e.kind);
	}

	private one(e: ReplayEntry): void {
		if (this.isOthers(e)) return;
		switch (e.kind) {
			case 'tool':
				if (e.id) this.tools.set(e.id, this.put(e));
				else this.put(e);
				return;
			// One whose beginning isn't in the record says nothing by itself.
			case 'result':
				this.change<Tool>(this.tools.get(e.id), (tool) => settled({ ...tool, result: e }));
				return;
			case 'call': {
				const parent = this.agent ? null : e.parent;
				const tool: Tool = { ...e, parent, kind: 'tool', mode: this.mode, asked: 'nobody' };
				if (parent) this.others.set(e.id, tool);
				else this.tools.set(e.id, this.put(tool));
				return;
			}
			case 'given':
				if (e.target) {
					this.change<Tool>(this.tools.get(e.id), (tool) => ({ ...tool, target: e.target }));
				}
				return;
			case 'wrote':
				this.put({ ...e, kind: 'you', pictures: 0 });
				return;
			case 'turn':
				if (!this.agent) this.open = -1;
				if (e.mode) this.mode = e.mode;
				return;
			case 'mode':
				this.mode = e.mode;
				if (!this.agent) this.put(e);
				return;
			case 'piece': {
				const { kind: _, parent: __, ...piece } = e;
				const last = this.all[this.open];
				if (last?.kind === 'said' && last.message === e.message) {
					// One list for all of it: an answer can have tens of thousands.
					const pieces = last.pieces ?? [];
					pieces.push(e.off);
					// Only the beginning is shown in the list.
					const text = last.text.length < 300 ? last.text + e.text : last.text;
					this.all[this.open] = { ...last, text, pieces };
				} else {
					this.open = this.put({ ...piece, kind: 'said', done: false, pieces: [e.off] });
				}
				return;
			}
			case 'ended':
				this.ended(e);
				return;
			case 'asked': {
				const { id, call, ...rest } = e;
				const at = this.tools.get(call);
				const tool = at === undefined ? this.others.get(call) : (this.all[at] as Tool);
				const asked: Asked = { ...rest, tool: tool ?? null };
				const saying = this.open;
				this.requests.set(id, this.put(asked));
				// The log doesn’t say whose request it is, so an agent’s message goes on after it.
				if (this.agent) this.open = saying;
				this.change<Tool>(at, (raw) => ({ ...raw, asked }));
				return;
			}
			case 'question': {
				const { id, ...rest } = e;
				this.requests.set(id, this.put(rest));
				return;
			}
			case 'answered': {
				const at = this.requests.get(e.id);
				this.change<Asked>(at, (raw) => ({ ...raw, answer: e }));
				const now = at === undefined ? undefined : this.all[at];
				if (now?.kind === 'asked' && now.tool) {
					this.change<Tool>(this.tools.get(now.tool.id), (tool) =>
						settled({ ...tool, asked: now })
					);
				}
				return;
			}
			case 'back': {
				const at = this.all.findLastIndex((raw) => raw.kind === 'terminal');
				this.change<Of<'terminal'>>(at, (raw) => ({ ...raw, back: e }));
				return;
			}
			default:
				this.put(e);
		}
	}

	private ended(e: Of<'ended'>): void {
		this.cost = e.cost ?? this.cost;
		if (e.reason !== 'end_turn') {
			this.put(e);
			return;
		}
		this.open = -1;
		const last = this.all.length - 1;
		this.change<Raw>(last, (raw) => (raw.kind === 'said' ? { ...raw, done: true } : raw));
	}
}

/** One that nobody allowed didn't fail: it didn't happen. */
function settled(tool: Tool & { result?: Result }): Raw {
	const { asked, result } = tool;
	const answer = typeof asked === 'object' ? asked.answer : undefined;
	if (!result || result.ok || !answer || answer.outcome === 'allowed') return tool;
	return { ...tool, result: { ...result, denied: true } };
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

/** How many steps after `raw` changed the file `path` as well. */
export function laterChanges(
	steps: readonly Step[],
	raw: Raw,
	path: string,
	cwd: string | null
): number {
	const key = fileKey(path, cwd);
	const from = steps.findIndex((s) => s.raw.off === raw.off && s.raw.part === raw.part);
	if (from < 0) return 0;
	return steps
		.slice(from + 1)
		.filter(
			({ raw: r }) =>
				r.kind === 'tool' && r.act === 'edit' && r.result?.ok && fileKey(r.target, cwd) === key
		).length;
}

export const isFailed = (s: Step) => s.raw.result?.ok === false && !s.raw.result.denied;

export type Filter = 'all' | 'changes' | 'commands' | 'failed' | 'words' | 'asked';
export const FILTERS: { id: Filter; label: string }[] = [
	{ id: 'all', label: 'All steps' },
	{ id: 'changes', label: 'Changed files' },
	{ id: 'commands', label: 'Commands' },
	{ id: 'failed', label: 'Failed' },
	{ id: 'words', label: 'What was said' },
];
/** Only where Ikenga knows who was asked. */
export const ASKED: { id: Filter; label: string } = { id: 'asked', label: 'Allowed and refused' };

const actOf = (s: Step): ReplayAct | null => (s.raw.kind === 'tool' ? s.raw.act : null);

export function passes(s: Step, filter: Filter): boolean {
	switch (filter) {
		case 'all':
			return true;
		case 'changes':
			return actOf(s) === 'edit' || (s.raw.result?.files ?? 0) > 0;
		case 'asked':
			return s.raw.kind === 'asked';
		case 'commands':
			return actOf(s) === 'run';
		case 'failed':
			return isFailed(s);
		case 'words':
			return ['you', 'said', 'command', 'question'].includes(s.raw.kind);
	}
}

/** Whether one of `lines` of the record is this step’s. */
export function isIn(s: Step, lines: ReadonlySet<number>): boolean {
	const has = (at: number | null | undefined) => at != null && lines.has(at);
	return (s.reads ?? [s.raw]).some(
		(r) =>
			has(r.off) ||
			has(r.result?.off) ||
			has(lastOf(r)) ||
			(r.kind === 'said' && r.pieces?.some(has) === true)
	);
}

/** Where the last that belongs to it is. */
export function lastOf(r: Raw): number | null {
	if (r.kind === 'said') return r.pieces?.at(-1) ?? null;
	if (r.kind === 'question') return r.answer?.off ?? null;
	return r.result?.off ?? null;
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

/** Without what steers a terminal; and what would hide or turn the rest around is written out. */
const firstLine = (text: string) => exactText(plainOutput(text.trim().split('\n', 1)[0] ?? ''));
/** What ran, or would have: nothing is taken out. */
const commandLine = (text: string) => exactText(text.trim().split('\n', 1)[0] ?? '');

/** `mcp__github__get_issue` is `get issue` of `github`. */
function toolName(name: string): { name: string; of: string | null } {
	const [mcp, of, ...rest] = name.split('__');
	return mcp === 'mcp' && of && rest.length
		? { name: rest.join('__').replace(/_/g, ' '), of }
		: { name, of: null };
}

/** What is asked about, in a sentence. */
function thing(r: Asked): string {
	switch (r.tool?.act) {
		case 'run':
			return 'a command';
		case 'edit':
			return 'a change';
		case 'read':
			return 'reading a file';
		case 'web':
			return 'using the web';
		case 'search':
			return 'a search';
		case 'agent':
			return 'another agent';
		default: {
			const { name, of } = toolName(r.name || r.tool?.name || 'a tool');
			return of ? `${name} of ${of}` : name;
		}
	}
}

const NOT_ANSWERED: Record<string, string> = {
	expired: 'nobody answered in time',
	interrupted: 'Ikenga stopped before anyone answered',
	cancelled: 'it was over before anyone answered',
};

export const whyNot = (outcome: string) =>
	NOT_ANSWERED[outcome] ?? 'it closed before anyone answered';

/** `You, on Pixel 8`. What the log doesn't say is said as that. */
export function whoWords(by: ReplayBy | null): string {
	const on = by?.name ? `, on ${by.name}` : '';
	if (by?.owner === true) return `You${on}`;
	if (by?.owner === false) return `Somebody you share the project with${on}`;
	return by?.name
		? `From ${by.name}. Whether that was you isn’t in the log`
		: 'The log doesn’t say who';
}

function askedWords(r: Asked, engine: string): string {
	const { answer } = r;
	const what = thing(r);
	if (!answer) return `${engine} asks to allow ${what}`;
	const did =
		answer.outcome === 'allowed' ? 'allowed' : answer.outcome === 'denied' ? 'refused' : '';
	if (!did) return `Nobody allowed ${what}`;
	const owner = answer.by?.owner;
	if (owner === true) return `You ${did} ${what}`;
	if (owner === false) return `Somebody else ${did} ${what}`;
	return `${what[0]?.toUpperCase()}${what.slice(1)} was ${did}`;
}

/** Modes that answer in advance. */
const LOOSE = new Set(['auto', 'autoReview', SKIP]);

/** Why nobody was asked about a call that could have needed it, as far as the log says. */
export function unasked(r: Raw): string | null {
	if (r.kind !== 'tool' || r.asked !== 'nobody' || !r.result) return null;
	if (r.act !== 'run' && r.act !== 'edit' && r.act !== 'web') return null;
	const why = r.mode && LOOSE.has(r.mode) ? ` “${modeName(r.mode)}” was on.` : '';
	return `Ikenga wasn’t asked about this.${why}`;
}

/** How long it ran: not how long it waited to be allowed. */
export function secondsOf(r: Raw): number | null {
	const asked = r.kind === 'tool' && typeof r.asked === 'object' ? r.asked.answer : undefined;
	const [from, to] = [Date.parse(asked?.at ?? r.at ?? ''), Date.parse(r.result?.at ?? '')];
	return Number.isFinite(from) && Number.isFinite(to) ? Math.max(0, (to - from) / 1000) : null;
}

export function timeWords(seconds: number): string {
	if (seconds < 1) return 'less than a second';
	const s = Math.round(seconds);
	if (s < 60) return s === 1 ? '1 second' : `${s} seconds`;
	const m = Math.round(s / 60);
	return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

const sentWords = (pictures: number, files: number) =>
	pictures > 0
		? pictures === 1
			? 'A picture'
			: `${pictures} pictures`
		: files === 1
			? 'A file'
			: `${files} files`;

/** What another agent is called in its own steps, in the place of `Claude`. */
export const AGENT = 'The agent';

/** The call that began the agent whose steps these can be, if it is one. */
export const agentOf = (r: Raw): { call: string; id: string | null; name: string } | null =>
	r.kind === 'tool' && r.act === 'agent' && r.id
		? { call: r.id, id: r.result?.agent ?? null, name: firstLine(r.target) || 'Another agent' }
		: null;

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
			return { title: commandLine(r.target) || 'A command', sub: firstLine(r.note) };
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

export function wordsOf(s: Step, cwd: string | null, live = false, engine = 'Claude'): Words {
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
				title: engine === AGENT ? 'What it was told' : 'You',
				sub: firstLine(r.text) || sentWords(r.pictures, r.files ?? 0),
			};
		case 'command':
			return { ...none, title: `You used ${r.text}`, sub: '' };
		case 'said':
			return { ...none, title: r.done ? 'Finished' : `${engine} said`, sub: firstLine(r.text) };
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
		case 'asked': {
			const { answer } = r;
			const target = r.tool ? fromHere(commandLine(r.tool.target), cwd) : '';
			const about = [
				target,
				answer?.outcome === 'allowed' && 'once',
				answer && !['allowed', 'denied'].includes(answer.outcome) && whyNot(answer.outcome),
				!answer && live && 'waiting',
				r.tool?.parent && 'asked by another agent',
			];
			const bad = answer !== undefined && answer.outcome !== 'allowed';
			const sub = about.filter(Boolean).join(', ');
			return { ...none, title: askedWords(r, engine), sub, bad };
		}
		case 'question': {
			const { answer } = r;
			const said = answer?.outcome === 'answered';
			const sub = said
				? answer.by?.owner === false
					? 'Answered by somebody else'
					: 'Answered'
				: answer
					? `Not answered: ${whyNot(answer.outcome)}`
					: live
						? 'Waiting for an answer'
						: '';
			return { ...none, title: `${engine} asked: ${firstLine(r.text)}`, sub };
		}
		case 'terminal':
			return {
				...none,
				title: 'It went on in a terminal',
				sub: 'What was said there isn’t saved here',
			};
		case 'mode':
			return {
				...none,
				title: `“${modeName(r.mode)}” from here on`,
				sub: 'What it may do without asking',
			};
		case 'notice':
			return r.code === 'plan'
				? { ...none, title: 'It updated its list', sub: '' }
				: { ...none, title: r.text || r.code, sub: '' };
		case 'ended': {
			const title = {
				cancelled: 'It was stopped',
				interrupted: 'It was cut short',
				expired: 'It waited too long for an answer',
			}[r.reason];
			const bad = r.reason !== 'cancelled';
			return { ...none, title: title ?? 'It failed', sub: firstLine(r.text), bad };
		}
		case 'other':
			return { ...none, title: 'Something this Ikenga doesn’t know', sub: r.name };
		case 'tool': {
			const { title, sub } = toolWords(r, cwd);
			const { result } = r;
			const lines = { added: r.added ?? 0, removed: r.removed ?? 0 };
			if (!result) {
				const answer = typeof r.asked === 'object' ? r.asked.answer : undefined;
				if (answer && answer.outcome !== 'allowed') {
					return { ...none, ...lines, title: `Not allowed: ${title}`, sub, bad: true };
				}
				const waits = typeof r.asked === 'object' && !answer;
				const now = waits ? 'Waiting to be allowed' : 'Still running';
				return { ...none, ...lines, title, sub: live ? now : sub };
			}
			const change = {
				added: result.added || lines.added,
				removed: result.removed || lines.removed,
			};
			if (result.denied) return { ...change, title: `Not allowed: ${title}`, sub, bad: true };
			if (!result.ok) {
				const exit = result.exit === null ? '' : `Exit ${result.exit}`;
				const why = [exit, result.why].filter(Boolean).join(', ');
				return { ...change, title: `${title} failed`, sub: why || sub, bad: true };
			}
			if (r.act !== 'run') return { ...change, title, sub, bad: false };
			const files = result.files === 1 ? '1 file changed' : `${result.files} files changed`;
			const took = secondsOf(r);
			const about = [
				unasked(r) && r.mode === SKIP && 'Nobody was asked',
				sub,
				result.files > 0 && files,
				took !== null && took >= 1 && timeWords(took),
			];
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
