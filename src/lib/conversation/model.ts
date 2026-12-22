// A finished or running agent conversation as things to draw: transcript
// events (`claude_read_jsonl`) or a run's text output (`chi_status`) in, a flat
// list of turns out. Pure, and tied to no screen: the phone client is the first
// user, the desktop can be another. Never import it from
// `src/shell/companion/` (ADR-021; `companion.conformance.test.ts`).

import type { ChatEvent } from '@/lib/tauri-cmd';

export interface ToolCall {
	id: string;
	name: string;
	/** One line naming what it acted on (the command, the file…), or ''. */
	summary: string;
	input: string;
	/** `null` while there is no result. */
	output: string | null;
	state: 'pending' | 'ok' | 'error';
}

export type ConversationItem =
	| { kind: 'user'; key: string; text: string }
	| { kind: 'assistant'; key: string; text: string }
	| { kind: 'thinking'; key: string; text: string }
	/** Calls made back to back, with no text between them. */
	| { kind: 'tools'; key: string; calls: ToolCall[] };

const RUN_LIVE = new Set(['queued', 'starting', 'running', 'awaiting_auth']);

/** Whether a run in this state may still change. */
export function isRunLive(status: string): boolean {
	return RUN_LIVE.has(status);
}

/** Input fields that say what a tool call is about, best first. */
const SUMMARY_FIELDS = [
	'command',
	'file_path',
	'path',
	'notebook_path',
	'pattern',
	'url',
	'query',
	'description',
	'prompt',
	'skill',
] as const;

const SUMMARY_MAX = 120;

function oneLine(s: string): string {
	const line = s.replace(/\s+/g, ' ').trim();
	return line.length > SUMMARY_MAX ? `${line.slice(0, SUMMARY_MAX)}…` : line;
}

export function toolSummary(input: unknown): string {
	if (typeof input === 'string') return oneLine(input);
	if (!input || typeof input !== 'object') return '';
	const fields = input as Record<string, unknown>;
	for (const f of SUMMARY_FIELDS) {
		const v = fields[f];
		if (typeof v === 'string' && v.trim()) return oneLine(v);
	}
	return '';
}

function toText(value: unknown): string {
	if (value === null || value === undefined) return '';
	if (typeof value === 'string') return value;
	return JSON.stringify(value, null, 2);
}

/** A tool result's text: its text blocks, with other blocks named. */
export function toolOutputText(output: unknown): string {
	if (!Array.isArray(output)) return toText(output);
	return output
		.map((block) => {
			if (typeof block === 'string') return block;
			const b = (block ?? {}) as { type?: unknown; text?: unknown };
			if (b.type === 'text' && typeof b.text === 'string') return b.text;
			if (b.type === 'image') return '[image]';
			return toText(block);
		})
		.join('\n');
}

/**
 * What a user turn reads as, or `null` when nothing in it is the person's.
 * Claude Code records a slash command as tags (`<command-name>/review…`) and
 * its local output as another "user" turn, and folds reminders into prompts.
 */
export function userTurnText(raw: string): string | null {
	const tag = (name: string) =>
		new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(raw)?.[1].trim() ?? '';
	if (/^\s*<local-command-(stdout|stderr|caveat)>/.test(raw)) return null;
	if (/^\s*<command-(name|message)>/.test(raw)) {
		return [tag('command-name') || tag('command-message'), tag('command-args')]
			.filter(Boolean)
			.join(' ');
	}
	const text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
	return text || null;
}

/** Small, stable string hash (djb2): keys for turns that carry no id. */
function hash(s: string): string {
	let h = 5381;
	for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
	return (h >>> 0).toString(36);
}

/**
 * Transcript events as turns, oldest first. Keys come from ids or content,
 * never from position: the caller re-reads a sliding window of the
 * transcript, and a tool card opened by hand must stay open when it slides.
 */
export function conversationFromEvents(events: readonly ChatEvent[]): ConversationItem[] {
	const items: ConversationItem[] = [];
	const calls = new Map<string, ToolCall>();
	const used = new Map<string, number>();
	const key = (base: string) => {
		const n = used.get(base) ?? 0;
		used.set(base, n + 1);
		return n === 0 ? base : `${base}:${n}`;
	};
	const addCall = (call: ToolCall) => {
		calls.set(call.id, call);
		const last = items.at(-1);
		if (last?.kind === 'tools') last.calls.push(call);
		else items.push({ kind: 'tools', key: key(`t:${call.id}`), calls: [call] });
	};

	for (const e of events) {
		switch (e.kind) {
			case 'user_text': {
				const text = userTurnText(e.text);
				if (text) items.push({ kind: 'user', key: key(`u:${hash(text)}`), text });
				break;
			}
			case 'text':
				if (e.delta.trim()) {
					items.push({ kind: 'assistant', key: key(`a:${hash(e.delta)}`), text: e.delta });
				}
				break;
			case 'thinking':
				// Often recorded empty (only its signature is kept).
				if (e.delta.trim()) {
					items.push({ kind: 'thinking', key: key(`h:${hash(e.delta)}`), text: e.delta });
				}
				break;
			case 'tool_use':
				addCall({
					id: e.id,
					name: e.name || 'Tool',
					summary: toolSummary(e.input),
					input: toText(e.input),
					output: null,
					state: 'pending',
				});
				break;
			case 'tool_result': {
				const output = toolOutputText(e.output);
				const state = e.isError ? 'error' : 'ok';
				const call = calls.get(e.id);
				if (call) {
					call.output = output;
					call.state = state;
				} else {
					// Its call is before the window that was read.
					addCall({ id: e.id, name: 'Tool result', summary: '', input: '', output, state });
				}
				break;
			}
			default:
				break;
		}
	}
	return items;
}

/**
 * A run known only by its prompt and its text output (every engine but
 * Claude). `chi_status` answers the prompt as the output until the run has
 * written any, so that echo is not a reply.
 */
export function conversationFromRun(run: {
	runId: string;
	prompt?: string | null;
	output?: string | null;
}): ConversationItem[] {
	const items: ConversationItem[] = [];
	const prompt = run.prompt?.trim();
	const output = run.output?.trim();
	if (prompt) items.push({ kind: 'user', key: `u:${run.runId}`, text: prompt });
	if (output && output !== prompt) {
		items.push({ kind: 'assistant', key: `a:${run.runId}`, text: output });
	}
	return items;
}

/** How many events of a transcript answer count against the `tail` asked for
 *  (the leading `session_init` does not). */
export function tailCount(events: readonly ChatEvent[]): number {
	return events.filter((e) => e.kind !== 'session_init').length;
}
