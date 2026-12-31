// What the server logged, as things to draw (docs/chat/spec.md §6.3). No I/O
// and no clock: the same events always give the same turns.
//
// `ConversationModel` keeps mutable records and hands out immutable `Turn`s:
// a turn that didn't change is the same object as last time, so a view redraws
// only what an event touched, however long the conversation is.

import type { SessionEvent, SessionEventMessage } from '@/lib/transport/chat-client';
import type { Answers, Ask, Question, Step, Turn, TurnItem, Who } from './contract';
import type { SessionFile } from './files';
import { modeName } from './modes';
import { exactText, plainOutput } from './text';

type Obj = Record<string, unknown>;

const obj = (v: unknown): Obj =>
	v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Known, and nothing to draw: the queue and controls come with the
 *  session's state, and `hidden` is what a share may not see. */
const SILENT = new Set([
	'prompt_queued',
	'prompt_unqueued',
	'hidden',
	'available_commands_update',
	'usage_update',
	'session_info_update',
	'config_option_update',
]);

const SUBAGENT_TOOLS = new Set(['Task', 'Agent']);

// ─── records ─────────────────────────────────────────────────────────────────

interface StepRecord {
	r: 'step';
	seq: number;
	id: string;
	/** Seen as a `tool_call`, not only as an update to one before the window. */
	known: boolean;
	tool: string | null;
	kind: string;
	label: string;
	input: Obj;
	diffs: Step['diffs'];
	state: Step['state'];
	startedAt: number;
	endedAt: number | null;
	output: string | null;
	truncated: boolean;
	inputTruncated: boolean;
	files: SessionFile[];
	/** Its approval, if it needed one. */
	ask: AskRecord | null;
	children: Rec[];
	drawn: TurnItem | Step | null;
}

interface AskRecord {
	r: 'ask';
	seq: number;
	ask: Omit<Ask, 'engine' | 'kind' | 'target' | 'cwd' | 'claim' | 'diffs'>;
	callId: string | null;
	step: StepRecord | null;
	drawn: TurnItem | null;
}

type Rec =
	| StepRecord
	| AskRecord
	| { r: 'text'; seq: number; message: string | null; text: string; drawn: TurnItem | null }
	| {
			r: 'thought';
			seq: number;
			message: string | null;
			text: string;
			from: number;
			ms: number | null;
			drawn: TurnItem | null;
	  }
	| { r: 'files'; seq: number; files: SessionFile[]; drawn: TurnItem | null }
	| {
			r: 'question';
			seq: number;
			question: Omit<Question, 'engine'>;
			drawn: TurnItem | null;
	  }
	/** Never changes once made. */
	| { r: 'item'; seq: number; item: TurnItem };

interface TurnRecord {
	id: string;
	prompt: Turn['prompt'];
	promptSeq: number | null;
	startedAt: number;
	end: Turn['end'];
	endedAt: number | null;
	recs: Rec[];
	first: number;
	last: number;
	/** `null`: changed since it was last handed out. */
	drawn: Turn | null;
}

/** Things that happened with no turn running, such as a change of model. They
 *  have no prompt and no end to draw. */
export function isBetweenTurns(turn: Turn): boolean {
	return turn.id.startsWith('between:');
}

/** The start of this turn is in events that aren't loaded. */
export function isCutTurn(turn: Turn): boolean {
	return turn.id.startsWith('cut:');
}

// ─── reading events ──────────────────────────────────────────────────────────

const meta = (e: SessionEvent): Obj => obj(obj(e._meta).ikenga);

function whoOf(v: unknown): Who | null {
	const w = obj(v);
	const via = str(w.via);
	if (!via) return null;
	const who: Who = { via };
	if (str(w.device_id)) who.device_id = str(w.device_id)!;
	if (str(w.name)) who.name = str(w.name)!;
	return who;
}

/** The host sends each answer as text. */
function answersOf(v: unknown): Answers {
	return Object.fromEntries(
		Object.entries(obj(v)).filter((a): a is [string, string] => typeof a[1] === 'string')
	);
}

const nameOf = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

function fileOf(v: Obj): SessionFile | null {
	const path = str(v.path);
	const name = str(v.name) ?? (path ? nameOf(path) : null);
	if (!name) return null;
	return {
		attachmentId: str(v.attachmentId) ?? str(v.id),
		path: path ?? name,
		name,
		mime: str(v.mime) ?? 'application/octet-stream',
		size: num(v.size) ?? 0,
	};
}

const LABELS: Record<string, string> = {
	Read: 'Read',
	Glob: 'Found files',
	Grep: 'Searched',
	WebSearch: 'Searched the web',
	WebFetch: 'Read a page',
	Write: 'Wrote',
	Edit: 'Edited',
	MultiEdit: 'Edited',
	NotebookEdit: 'Edited',
	Bash: 'Ran a command',
	BashOutput: 'Checked a command',
	KillShell: 'Ended a command',
	KillBash: 'Ended a command',
	TodoWrite: 'Updated its list',
	Task: 'Subagent',
	Agent: 'Subagent',
	Skill: 'Used a skill',
	ToolSearch: 'Looked for a tool',
	ExitPlanMode: 'Finished its plan',
};

const KIND_LABELS: Record<string, string> = {
	read: 'Read',
	edit: 'Edited',
	delete: 'Deleted',
	move: 'Moved',
	search: 'Searched',
	execute: 'Ran a command',
	fetch: 'Read a page',
};

function labelOf(tool: string | null, kind: string, title: string | null): string {
	if (tool && LABELS[tool]) return LABELS[tool];
	const mcp = tool && /^mcp__(.+?)__(.+)$/.exec(tool);
	if (mcp) return `Used ${mcp[2].replace(/_/g, ' ')} (${mcp[1].replace(/_/g, ' ')})`;
	if (tool) return `Used ${tool}`;
	return KIND_LABELS[kind] ?? title ?? 'Used a tool';
}

/** Input fields that name what a call acts on, best first. */
const TARGETS = [
	'command',
	'file_path',
	'notebook_path',
	'path',
	'filePath',
	'pattern',
	'url',
	'query',
	'skill',
	'description',
];

function targetOf(rec: StepRecord): string | null {
	const { input } = rec;
	const order = SUBAGENT_TOOLS.has(rec.tool ?? '')
		? ['description', 'prompt']
		: rec.kind === 'search'
			? ['pattern', 'query', 'path']
			: TARGETS;
	for (const field of order) {
		const v = str(input[field]);
		if (v?.trim()) return exactText(v);
		// Codex sends a command as its words.
		if (field === 'command' && Array.isArray(input[field])) {
			return exactText(list(input[field]).join(' '));
		}
	}
	return rec.diffs[0]?.path ?? null;
}

/** Tools whose target (with the diff, for an edit) is all there is to know. */
const ONE_TARGET = new Set(['Bash', 'Read', 'Glob', 'WebSearch', 'WebFetch', 'Skill']);

/** For a request, nothing may be left out: unless one field says all of it,
 *  the whole input is shown. */
function wholeTarget(rec: StepRecord): string | null {
	const main = targetOf(rec);
	if (main && (rec.diffs.length || (rec.tool ? ONE_TARGET.has(rec.tool) : rec.input.command))) {
		return main;
	}
	return Object.keys(rec.input).length ? exactText(JSON.stringify(rec.input, null, 2)) : null;
}

/** ACP `content`: its text, and its diffs. */
function contentOf(content: unknown): { text: string | null; diffs: Step['diffs'] } {
	const texts: string[] = [];
	const diffs: Step['diffs'] = [];
	for (const raw of list(content)) {
		const c = obj(raw);
		if (c.type === 'diff' && str(c.path) !== null) {
			diffs.push({
				path: exactText(str(c.path)!),
				oldText: str(c.oldText) === null ? null : exactText(str(c.oldText)!),
				newText: exactText(str(c.newText) ?? ''),
			});
		} else if (c.type === 'content') {
			const inner = obj(c.content);
			if (inner.type === 'text') texts.push(str(inner.text) ?? '');
			else if (str(inner.type)) texts.push(`[${str(inner.type)}]`);
		}
	}
	return { text: texts.length ? texts.join('\n') : null, diffs };
}

const PICTURE: Record<string, string> = {
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
};

/** A picture the engine looked at, to show when its step is opened. */
function pictureRead(rec: StepRecord): SessionFile[] {
	const path = str(rec.input.file_path);
	const mime = path && PICTURE[path.split('.').at(-1)?.toLowerCase() ?? ''];
	if (rec.tool !== 'Read' || !mime || rec.state !== 'done') return [];
	return [{ attachmentId: null, path, name: nameOf(path), mime, size: 0 }];
}

const todoText = (items: unknown, text: string) =>
	list(items)
		.map(obj)
		.map((t) => {
			const mark = t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '▸' : '·';
			return `${mark} ${str(t[text]) ?? ''}`;
		})
		.join('\n');

// ─── the model ───────────────────────────────────────────────────────────────

export class ConversationModel {
	private events: SessionEventMessage[] = [];
	private recs: TurnRecord[] = [];
	private open: TurnRecord | null = null;
	private steps = new Map<string, { rec: StepRecord; turn: TurnRecord }>();
	private asks = new Map<string, { rec: AskRecord; turn: TurnRecord }>();
	private questions = new Map<string, { rec: Rec & { r: 'question' }; turn: TurnRecord }>();
	private prompts = new Set<string>();
	/** A subagent's step → the step it works for. */
	private parents = new Map<string, string>();
	private drawn: Turn[] | null = [];
	/** Who had it from which event on. */
	private changes: { seq: number; from: string; to: string }[] = [];
	/** The time of the event being applied. */
	private now = 0;

	/** `cwd`: the session's folder, for its requests. `past`: these events
	 *  stop before the newest, so nothing in them is still going on. */
	constructor(
		private engine: string,
		private cwd: string | null = null,
		private readonly past = false
	) {}

	/** The first event held, or `null` with none. */
	get firstSeq(): number | null {
		return this.events[0]?.seq ?? null;
	}

	get lastSeq(): number | null {
		return this.events.at(-1)?.seq ?? null;
	}

	/** The events held, oldest first. */
	held(): readonly SessionEventMessage[] {
		return this.events;
	}

	/** The key of the row that shows the message event `seq` is part of. */
	rowAt(seq: number): string | null {
		const turn = this.recs.findLast((t) => t.first <= seq);
		if (!turn) return null;
		if (turn.promptSeq === seq) return `p:${turn.id}`;
		const rec = turn.recs.findLast((r) => r.r === 'text' && r.seq <= seq);
		if (rec) return this.drawRec(rec as Exclude<Rec, StepRecord>, false).key;
		return turn.promptSeq === null ? null : `p:${turn.id}`;
	}

	/** Whether the prompt with this `client_id` is among the turns. */
	hasPrompt(clientId: string): boolean {
		return this.prompts.has(clientId);
	}

	/** Who had it at event `seq`. Without a change in what is held, it is who
	 *  has it now. */
	private engineAt(seq: number): string {
		const last = this.changes.findLast((c) => c.seq <= seq);
		return last?.to ?? this.changes[0]?.from ?? this.engine;
	}

	setSession(engine: string, cwd: string | null): void {
		if (engine === this.engine && cwd === this.cwd) return;
		this.engine = engine;
		this.cwd = cwd;
		this.rebuild();
	}

	clear(): void {
		this.events = [];
		this.rebuild();
	}

	/** Newer events, in order. One already held is skipped. */
	push(events: readonly SessionEventMessage[]): void {
		for (const e of events) {
			if (e.seq <= (this.events.at(-1)?.seq ?? 0)) continue;
			this.events.push(e);
			this.apply(e);
		}
	}

	/** An older page. */
	prepend(events: readonly SessionEventMessage[]): void {
		const first = this.firstSeq ?? Number.POSITIVE_INFINITY;
		const older = events.filter((e) => e.seq < first);
		if (!older.length) return;
		this.events = [...older, ...this.events];
		// An older page can hold the start of a turn, a message or a tool call,
		// so everything is read again. Turns that come out the same are kept.
		const before = new Map(this.recs.map((t) => [t.id, t]));
		this.rebuild();
		for (const turn of this.recs) {
			const was = before.get(turn.id);
			if (was?.drawn && was.first === turn.first && was.last === turn.last) {
				turn.drawn = was.drawn;
			}
		}
	}

	private rebuild(): void {
		this.recs = [];
		this.open = null;
		this.steps.clear();
		this.parents.clear();
		this.asks.clear();
		this.questions.clear();
		this.prompts.clear();
		this.changes = [];
		this.drawn = null;
		for (const e of this.events) this.apply(e);
	}

	turns(): Turn[] {
		this.drawn ??= this.recs.map((t) => {
			t.drawn ??= this.drawTurn(t);
			return t.drawn;
		});
		return this.drawn;
	}

	// ── applying one event ───────────────────────────────────────────────

	private touch(turn: TurnRecord, seq: number): void {
		turn.last = Math.max(turn.last, seq);
		turn.drawn = null;
		this.drawn = null;
	}

	private start(id: string, seq: number, time: number, ended = false): TurnRecord {
		const turn: TurnRecord = {
			id,
			prompt: null,
			promptSeq: null,
			startedAt: time,
			end: ended ? { reason: 'end_turn', error: null, durationMs: null } : null,
			endedAt: ended ? time : null,
			recs: [],
			first: seq,
			last: seq,
			drawn: null,
		};
		this.recs.push(turn);
		this.drawn = null;
		return turn;
	}

	/** The turn an engine's event belongs to. */
	private current(e: SessionEventMessage): TurnRecord {
		this.open ??= this.start(`cut:${e.seq}`, e.seq, e.time);
		return this.open;
	}

	/** Where something Ikenga says goes: into the turn, or between two. */
	private place(e: SessionEventMessage): TurnRecord {
		if (this.open) return this.open;
		const last = this.recs.at(-1);
		if (last?.id.startsWith('between:')) return last;
		return this.start(`between:${e.seq}`, e.seq, e.time, true);
	}

	private apply(m: SessionEventMessage): void {
		this.now = m.time;
		const e = m.event;
		const type = str(e.sessionUpdate) ?? str(e.type) ?? '';
		switch (type) {
			case 'turn_started': {
				// One left open here never got its end: the log was cut.
				if (this.open) this.close(this.open, m.time, 'interrupted', null);
				this.open = this.start(str(e.turn_id) ?? `turn:${m.seq}`, m.seq, m.time);
				// A part of a conversation may not hold the change itself.
				const by = str(e.engine);
				if (by && by !== this.changes.at(-1)?.to) {
					this.changes.push({ seq: m.seq, from: by, to: by });
				}
				return;
			}
			case 'user_message':
				this.userMessage(m);
				return;
			case 'turn_ended':
				this.turnEnded(m);
				return;
			case 'agent_message_chunk':
			case 'agent_thought_chunk':
				this.chunk(m, type === 'agent_message_chunk');
				return;
			case 'tool_call':
			case 'tool_call_update':
				this.toolCall(m, type === 'tool_call');
				return;
			case 'file':
				this.file(m);
				return;
			case 'ask_opened':
				this.askOpened(m);
				return;
			case 'question_opened':
				this.questionOpened(m);
				return;
			case 'ask_resolved':
			case 'question_resolved':
				this.resolved(m);
				return;
			case 'notice':
				this.notice(m, str(e.code) ?? 'notice', str(e.message) ?? str(e.text) ?? '');
				return;
			case 'terminal_opened':
			case 'terminal_closed':
				this.notice(m, type, str(e.message) ?? 'It was in a terminal.');
				return;
			case 'engine_changed': {
				const from = str(obj(e.previous).engine);
				const to = str(e.engine);
				if (from && to) {
					this.changes.push({ seq: m.seq, from, to });
					this.engine = to;
				}
				this.notice(m, type, str(e.message) ?? 'Another engine answers from here.');
				return;
			}
			case 'current_mode_update': {
				const mode = str(e.currentModeId) ?? '';
				this.notice(m, 'mode_changed', `Mode changed to ${modeName(mode)}.`);
				return;
			}
			case 'plan': {
				const turn = this.current(m);
				this.add(turn, turn.recs, {
					r: 'item',
					seq: m.seq,
					item: {
						type: 'steps',
						key: `s:${m.seq}`,
						steps: [
							{
								id: `plan:${m.seq}`,
								kind: 'think',
								title: 'Updated its list',
								target: null,
								state: 'done',
								startedAt: m.time,
								endedAt: m.time,
								output: plainOutput(todoText(e.entries, 'content')),
								truncated: false,
								diffs: [],
								files: [],
							},
						],
					},
				});
				return;
			}
			default:
				if (SILENT.has(type)) return;
				this.unknown(m);
				return;
		}
	}

	private unknown(m: SessionEventMessage): void {
		const turn = this.place(m);
		const parent = this.parentOf(m.event);
		this.add(turn, parent ? parent.children : turn.recs, {
			r: 'item',
			seq: m.seq,
			item: { type: 'unknown', key: `x:${m.seq}`, event: m.event },
		});
	}

	private notice(m: SessionEventMessage, code: string, text: string): void {
		const turn = this.place(m);
		const url = str(m.event.url);
		const clientId = str(m.event.client_id);
		if (clientId) this.prompts.add(clientId);
		this.add(turn, turn.recs, {
			r: 'item',
			seq: m.seq,
			item: {
				type: 'notice',
				key: `n:${m.seq}`,
				code,
				text,
				...(url && { url }),
				...(clientId && { clientId }),
			},
		});
	}

	private add(turn: TurnRecord, into: Rec[], rec: Rec): void {
		const last = into.at(-1);
		if (last) this.settle(last);
		into.push(rec);
		this.touch(turn, rec.seq);
	}

	/** `last` is no longer the end of its list: it has stopped streaming. */
	private settle(last: Rec): void {
		if (last.r === 'thought' && last.ms === null) {
			last.ms = Math.max(0, this.now - last.from);
			last.drawn = null;
		}
		if (last.r === 'text') last.drawn = null;
	}

	private userMessage(m: SessionEventMessage): void {
		const turn = this.current(m);
		const texts: string[] = [];
		const attachments: SessionFile[] = [];
		for (const raw of list(m.event.content)) {
			const block = obj(raw);
			if (block.type === 'text') texts.push(str(block.text) ?? '');
			else if (block.type === 'attachment') {
				const file = fileOf(block);
				if (file) attachments.push(file);
			}
		}
		const clientId = str(m.event.client_id);
		if (clientId) this.prompts.add(clientId);
		turn.promptSeq = m.seq;
		turn.prompt = {
			text: texts.join('\n'),
			attachments,
			from: whoOf(m.event.from),
			at: m.time,
			clientId,
		};
		this.touch(turn, m.seq);
	}

	private close(
		turn: TurnRecord,
		time: number,
		reason: NonNullable<Turn['end']>['reason'],
		error: string | null
	): void {
		turn.end = { reason, error, durationMs: null };
		turn.endedAt = time;
		const settleAll = (recs: Rec[]) => {
			const last = recs.at(-1);
			if (last) this.settle(last);
			for (const rec of recs) {
				if (rec.r !== 'step') continue;
				// It never reported back: `endedAt` stays null, which is how the
				// view tells "stopped" from "failed".
				if (rec.state === 'running') {
					rec.state = 'failed';
					rec.drawn = null;
				}
				settleAll(rec.children);
			}
		};
		settleAll(turn.recs);
		turn.drawn = null;
		this.drawn = null;
	}

	private turnEnded(m: SessionEventMessage): void {
		const e = m.event;
		const id = str(e.turn_id);
		// The end of a turn already closed, or of one before the window.
		const turn = this.open ?? this.recs.find((t) => t.id === id) ?? this.current(m);
		const reason = str(e.reason) as NonNullable<Turn['end']>['reason'] | null;
		const known = ['end_turn', 'cancelled', 'error', 'interrupted', 'expired'];
		this.close(turn, m.time, reason && known.includes(reason) ? reason : 'end_turn', str(e.error));
		turn.end!.durationMs = num(e.duration_ms);
		const cost = num(e.cost_usd);
		if (cost !== null) turn.end!.costUsd = cost;
		const total = num(e.cost_total_usd);
		if (total !== null) turn.end!.totalUsd = total;
		this.touch(turn, m.seq);
		this.open = null;
	}

	private parentOf(e: SessionEvent): StepRecord | null {
		const id = str(meta(e).parentToolUseId);
		return (id && this.steps.get(id)?.rec) || null;
	}

	/** The list an event belongs in, with everything above it marked changed. */
	private listFor(turn: TurnRecord, e: SessionEvent): Rec[] {
		const parent = this.parentOf(e);
		if (!parent) return turn.recs;
		this.dirty(parent.id);
		return parent.children;
	}

	/** A step changed: so did every subagent it is inside. */
	private dirty(id: string): void {
		for (let at = this.steps.get(id); at; ) {
			at.rec.drawn = null;
			if (at.rec.ask) at.rec.ask.drawn = null;
			this.touch(at.turn, at.turn.last);
			const up = this.parents.get(at.rec.id);
			at = up ? this.steps.get(up) : undefined;
		}
	}

	private chunk(m: SessionEventMessage, reply: boolean): void {
		const content = obj(m.event.content);
		if (content.type !== 'text') {
			this.unknown(m);
			return;
		}
		const text = str(content.text) ?? '';
		if (!text) return;
		const turn = this.current(m);
		const into = this.listFor(turn, m.event);
		const message = str(m.event.messageId);
		const last = into.at(-1);
		if (last && last.r === (reply ? 'text' : 'thought') && last.message === message) {
			last.text += text;
			last.drawn = null;
			this.touch(turn, m.seq);
			return;
		}
		this.add(
			turn,
			into,
			reply
				? { r: 'text', seq: m.seq, message, text, drawn: null }
				: { r: 'thought', seq: m.seq, message, text, from: m.time, ms: null, drawn: null }
		);
	}

	private toolCall(m: SessionEventMessage, isCall: boolean): void {
		const e = m.event;
		const id = str(e.toolCallId);
		if (!id) {
			this.unknown(m);
			return;
		}
		let at = this.steps.get(id);
		if (!at) {
			const turn = this.current(m);
			const parent = this.parentOf(e);
			const into = this.listFor(turn, e);
			const rec: StepRecord = {
				r: 'step',
				seq: m.seq,
				id,
				known: isCall,
				tool: null,
				kind: 'other',
				label: 'Used a tool',
				input: {},
				diffs: [],
				state: 'running',
				startedAt: m.time,
				endedAt: null,
				output: null,
				truncated: false,
				inputTruncated: false,
				files: [],
				ask: null,
				children: [],
				drawn: null,
			};
			at = { rec, turn };
			this.steps.set(id, at);
			if (parent) this.parents.set(id, parent.id);
			this.add(turn, into, rec);
			// Its approval can arrive first.
			for (const ask of this.asks.values()) {
				if (ask.rec.callId === id) this.link(ask.rec, rec, ask.turn);
			}
		}
		const { rec, turn } = at;
		const info = meta(e);
		rec.tool = str(info.toolName) ?? rec.tool;
		rec.kind = str(e.kind) ?? rec.kind;
		if (e.rawInput !== undefined) rec.input = obj(e.rawInput);
		if (isCall || str(e.title) || str(e.kind)) {
			rec.label = labelOf(rec.tool, rec.kind, str(e.title));
		}
		const { text, diffs } = contentOf(e.content);
		if (diffs.length) rec.diffs = diffs;
		if (text !== null) rec.output = plainOutput(text);
		if (info.truncated === true) {
			if (isCall) rec.inputTruncated = true;
			else rec.truncated = true;
		}
		const status = str(e.status);
		if (status === 'completed' || status === 'failed') {
			rec.state = status === 'failed' ? 'failed' : 'done';
			rec.endedAt = m.time;
		}
		if (isCall && rec.tool === 'TodoWrite') {
			rec.output = plainOutput(todoText(rec.input.todos, 'content'));
		}
		const plan = isCall && rec.tool === 'ExitPlanMode' ? str(rec.input.plan) : null;
		if (plan) {
			// The plan is something to read, not a detail of a step.
			const into = this.parentOf(e)?.children ?? turn.recs;
			into.splice(into.indexOf(rec), 0, {
				r: 'text',
				seq: m.seq,
				message: `plan:${id}`,
				text: plan,
				drawn: null,
			});
		}
		this.dirty(id);
		this.touch(turn, m.seq);
	}

	private file(m: SessionEventMessage): void {
		const file = fileOf(m.event);
		if (!file) {
			this.unknown(m);
			return;
		}
		// A project file's event carries no id of its own.
		file.attachmentId = str(m.event.attachmentId);
		const call = str(m.event.tool_call_id);
		const at = call ? this.steps.get(call) : undefined;
		if (at) {
			at.rec.files = [...at.rec.files.filter((f) => f.path !== file.path), file];
			this.dirty(at.rec.id);
			this.touch(at.turn, m.seq);
			// An edit's own card opens the file it changed.
			if (isEdit(at.rec)) return;
		}
		const turn = at?.turn ?? this.place(m);
		const parent = call ? this.parents.get(call) : undefined;
		const into = (parent && this.steps.get(parent)?.rec.children) || turn.recs;
		const last = into.at(-1);
		if (last?.r === 'files') {
			last.files = [...last.files.filter((f) => f.path !== file.path), file];
			last.drawn = null;
			this.touch(turn, m.seq);
		} else {
			this.add(turn, into, { r: 'files', seq: m.seq, files: [file], drawn: null });
		}
	}

	/** Put the approval before the call it is about. */
	private link(ask: AskRecord, step: StepRecord, turn: TurnRecord): void {
		ask.step = step;
		ask.drawn = null;
		step.ask = ask;
		step.drawn = null;
		const parent = this.parents.get(step.id);
		const home = (parent && this.steps.get(parent)?.rec.children) || turn.recs;
		const was = turn.recs.lastIndexOf(ask);
		if (was >= 0) turn.recs.splice(was, 1);
		const at = home.lastIndexOf(step);
		// A request must never be hidden inside a closed subagent: it stays in
		// the turn's own list.
		if (parent) turn.recs.push(ask);
		else home.splice(at < 0 ? home.length : at, 0, ask);
		this.touch(turn, turn.last);
	}

	private askOpened(m: SessionEventMessage): void {
		const e = m.event;
		const id = str(e.request_id);
		if (!id) {
			this.unknown(m);
			return;
		}
		const turn = this.current(m);
		const rec: AskRecord = {
			r: 'ask',
			seq: m.seq,
			ask: {
				id,
				notificationId: num(e.notification_id),
				askedAt: m.time,
				expiresAt: num(e.expires_at),
				resolved: null,
				tool: str(e.tool) ?? '',
			},
			callId: str(e.tool_call_id),
			step: null,
			drawn: null,
		};
		this.asks.set(id, { rec, turn });
		this.add(turn, turn.recs, rec);
		const step = rec.callId ? this.steps.get(rec.callId) : undefined;
		if (step) this.link(rec, step.rec, turn);
	}

	private questionOpened(m: SessionEventMessage): void {
		const e = m.event;
		const id = str(e.request_id);
		if (!id) {
			this.unknown(m);
			return;
		}
		const turn = this.current(m);
		const rec: Rec & { r: 'question' } = {
			r: 'question',
			seq: m.seq,
			question: {
				id,
				notificationId: num(e.notification_id),
				askedAt: m.time,
				expiresAt: num(e.expires_at),
				resolved: null,
				questions: list(e.questions)
					.map(obj)
					.map((q) => ({
						question: str(q.question) ?? '',
						...(str(q.header) ? { header: str(q.header)! } : {}),
						multiSelect: q.multiSelect === true,
						options: list(q.options)
							.map(obj)
							.map((o) => ({
								label: str(o.label) ?? '',
								...(str(o.description) ? { description: str(o.description)! } : {}),
							})),
					})),
			},
			drawn: null,
		};
		this.questions.set(id, { rec, turn });
		this.add(turn, turn.recs, rec);
	}

	private resolved(m: SessionEventMessage): void {
		const e = m.event;
		const id = str(e.request_id) ?? '';
		const outcome = str(e.outcome) ?? 'cancelled';
		const resolved = { outcome, by: whoOf(e.by), at: m.time };
		const ask = this.asks.get(id);
		if (ask) {
			ask.rec.ask = { ...ask.rec.ask, resolved };
			ask.rec.drawn = null;
			if (ask.rec.step) {
				// The wait for a person isn't time the tool took.
				if (ask.rec.step.state === 'running') ask.rec.step.startedAt = m.time;
				this.dirty(ask.rec.step.id);
			}
			this.touch(ask.turn, m.seq);
			return;
		}
		const question = this.questions.get(id);
		if (question) {
			question.rec.question = {
				...question.rec.question,
				resolved,
				...(e.answers ? { answers: answersOf(e.answers) } : {}),
			};
			question.rec.drawn = null;
			this.touch(question.turn, m.seq);
		}
		// Else it was opened before the window; there is nothing to change yet.
	}

	// ── handing out ──────────────────────────────────────────────────────

	private drawTurn(t: TurnRecord): Turn {
		return {
			id: t.id,
			prompt: t.prompt,
			items: this.drawItems(t.recs, t.end === null && !this.past),
			engine: this.engineAt(t.first),
			startedAt: t.startedAt,
			end: t.end && { ...t.end },
		};
	}

	private groups = new WeakMap<StepRecord, TurnItem & { type: 'steps' }>();

	private drawItems(recs: Rec[], live: boolean): TurnItem[] {
		const items: TurnItem[] = [];
		let group: { head: StepRecord; steps: Step[] } | null = null;
		const endGroup = () => {
			if (!group) return;
			const { head, steps } = group;
			const was = this.groups.get(head);
			const same =
				was && was.steps.length === steps.length && was.steps.every((s, i) => s === steps[i]);
			const item = same ? was : { type: 'steps' as const, key: `s:${head.id}`, steps };
			this.groups.set(head, item);
			items.push(item);
			group = null;
		};
		recs.forEach((rec, i) => {
			if (rec.r === 'step') {
				// While it waits for an answer, or was refused one, the request
				// says everything there is to say.
				if (rec.ask && rec.ask.ask.resolved?.outcome !== 'allowed') return;
				const item = this.drawStep(rec, live);
				if ('type' in item) {
					endGroup();
					items.push(item);
				} else {
					group ??= { head: rec, steps: [] };
					group.steps.push(item);
				}
				return;
			}
			endGroup();
			items.push(this.drawRec(rec, live && i === recs.length - 1));
		});
		endGroup();
		return items;
	}

	private drawRec(rec: Exclude<Rec, StepRecord>, last: boolean): TurnItem {
		if (rec.r === 'item') return rec.item;
		if (rec.drawn && (rec.drawn.type !== 'text' || rec.drawn.streaming === last)) return rec.drawn;
		switch (rec.r) {
			case 'text':
				rec.drawn = {
					type: 'text',
					// A plan shares its call's number.
					key: rec.message?.startsWith('plan:') ? rec.message : `t:${rec.seq}`,
					text: rec.text,
					streaming: last,
				};
				break;
			case 'thought':
				rec.drawn = { type: 'reasoning', key: `r:${rec.seq}`, text: rec.text, ms: rec.ms };
				break;
			case 'files':
				rec.drawn = { type: 'files', key: `f:${rec.seq}`, files: rec.files };
				break;
			case 'question':
				rec.drawn = {
					type: 'question',
					key: `q:${rec.question.id}`,
					question: { ...rec.question, engine: this.engineAt(rec.seq) },
				};
				break;
			case 'ask': {
				const step = rec.step;
				rec.drawn = {
					type: 'ask',
					key: `a:${rec.ask.id}`,
					ask: {
						...rec.ask,
						engine: this.engineAt(rec.seq),
						kind: step?.kind ?? 'other',
						target: step ? wholeTarget(step) : null,
						cwd: this.cwd,
						claim:
							step?.tool === 'Bash' ? exactText(str(step.input.description) ?? '') || null : null,
						diffs: step?.diffs ?? [],
						...(!step || step.inputTruncated ? { incomplete: true } : {}),
					},
				};
				break;
			}
		}
		return rec.drawn!;
	}

	private drawStep(rec: StepRecord, live: boolean): TurnItem | Step {
		if (rec.drawn) return rec.drawn;
		const step: Step = {
			id: rec.id,
			kind: rec.kind,
			title: rec.label,
			target: targetOf(rec),
			state: rec.state,
			startedAt: rec.startedAt,
			endedAt: rec.endedAt,
			output: rec.output,
			truncated: rec.truncated,
			diffs: rec.diffs,
			files: rec.files.length ? rec.files : pictureRead(rec),
		};
		if (SUBAGENT_TOOLS.has(rec.tool ?? '') || rec.children.length) {
			const running = live && rec.state === 'running';
			rec.drawn = {
				type: 'subagent',
				key: `g:${rec.id}`,
				step,
				items: this.drawItems(rec.children, running),
			};
		} else if (isEdit(rec)) rec.drawn = { type: 'edit', key: `e:${rec.id}`, step };
		else if (rec.kind === 'execute' && (rec.tool === null || rec.tool === 'Bash')) {
			rec.drawn = { type: 'command', key: `c:${rec.id}`, step };
		} else rec.drawn = step;
		return rec.drawn;
	}
}

function isEdit(rec: StepRecord): boolean {
	return rec.kind === 'edit' || rec.kind === 'delete' || rec.kind === 'move';
}

/** The turns in a list of events, oldest first. */
export function turnsFromEvents(events: readonly SessionEventMessage[], engine: string): Turn[] {
	const model = new ConversationModel(engine);
	model.push(events);
	return model.turns();
}
