// What each terminal's agent has been asked and has done, from the hook
// events: the last prompt, its recent tool calls, and the files it edited.
// Kept short on purpose (names and counts, never contents or output) and in
// memory only. One store for every surface, so a session reads the same in
// the Chi sidebar, the seat board and the Companion.

import { create } from 'zustand';
import { iykeFetch } from '@/lib/iyke/client';
import { editedPath } from './git-ledger';
import type { HookEventPayload } from './tool-call-feed';

export interface ToolCall {
	id: string;
	tool: string;
	/** The command, file or address it was called with, on one line. */
	subject: string;
	status: 'running' | 'ok' | 'failed';
}

export interface EditedFile {
	path: string;
	/** Lines its edits added and removed, summed. `null` once it was written
	 *  whole: what that replaced isn't known. */
	lines: { added: number; removed: number } | null;
}

export interface SessionLog {
	/** What the user last asked it, in the user's words. */
	prompt: string | null;
	/** Newest first. */
	tools: ToolCall[];
	/** Most recently edited first. */
	files: EditedFile[];
}

export const NO_LOG: SessionLog = { prompt: null, tools: [], files: [] };
const KEEP_TOOLS = 20;
const KEEP_FILES = 200;

export const useSessionLogStore = create<{ byTerminal: Record<string, SessionLog> }>(() => ({
	byTerminal: {},
}));

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

export function toolSubject(input: Record<string, unknown> | undefined): string {
	if (!input) return '';
	const first = [
		'command',
		'file_path',
		'notebook_path',
		'path',
		'pattern',
		'url',
		'query',
		'description',
	]
		.map((k) => text(input[k]))
		.find(Boolean);
	return (first ?? '').split('\n')[0]!.trim();
}

/** Lines added and removed by replacing `before` with `after`. */
export function lineChange(before: string, after: string): { added: number; removed: number } {
	const a = before === '' ? [] : before.split('\n');
	const b = after === '' ? [] : after.split('\n');
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let end = 0;
	while (
		end < a.length - start &&
		end < b.length - start &&
		a[a.length - 1 - end] === b[b.length - 1 - end]
	) {
		end++;
	}
	return { added: b.length - start - end, removed: a.length - start - end };
}

/** What one finished edit did to its file, or `null` when it wrote it whole. */
function editLines(p: HookEventPayload): EditedFile['lines'] {
	const input = p.tool_input ?? {};
	const edits = p.tool_name === 'Edit' ? [input] : p.tool_name === 'MultiEdit' ? input.edits : null;
	if (!Array.isArray(edits)) return null;
	const sum = { added: 0, removed: 0 };
	for (const e of edits as Record<string, unknown>[]) {
		const d = lineChange(text(e?.old_string), text(e?.new_string));
		sum.added += d.added;
		sum.removed += d.removed;
	}
	return sum;
}

/** One hook event, applied to what was known before it. Pure. */
export function nextLog(before: SessionLog, p: HookEventPayload): SessionLog {
	const event = p.hook_event_name;
	if (event === 'UserPromptSubmit') {
		const prompt = p.prompt?.trim();
		return prompt ? { ...before, prompt } : before;
	}
	const done = event === 'PostToolUse' || event === 'PostToolUseFailure';
	if (event !== 'PreToolUse' && !done) return before;

	const same = before.tools.findIndex((t) => t.id === p.tool_use_id && t.status === 'running');
	const known = same >= 0 ? before.tools[same]! : null;
	const call: ToolCall = {
		id: p.tool_use_id ?? `call-${before.tools.length}-${p.tool_name}`,
		tool: p.tool_name ?? 'Tool',
		subject: toolSubject(p.tool_input) || (known?.subject ?? ''),
		status: event === 'PreToolUse' ? 'running' : event === 'PostToolUse' ? 'ok' : 'failed',
	};
	const tools = known
		? before.tools.map((t, i) => (i === same ? call : t))
		: [call, ...before.tools].slice(0, KEEP_TOOLS);

	const path = editedPath(p);
	if (!path) return { ...before, tools };
	const lines = editLines(p);
	const was = before.files.find((f) => f.path === path);
	const file: EditedFile = {
		path,
		lines:
			lines && (!was || was.lines)
				? {
						added: lines.added + (was?.lines?.added ?? 0),
						removed: lines.removed + (was?.lines?.removed ?? 0),
					}
				: null,
	};
	const files = [file, ...before.files.filter((f) => f.path !== path)].slice(0, KEEP_FILES);
	return { ...before, tools, files };
}

export function recordEvent(terminalId: string, p: HookEventPayload): void {
	const { byTerminal } = useSessionLogStore.getState();
	const before = byTerminal[terminalId] ?? NO_LOG;
	const next = nextLog(before, p);
	if (next !== before) {
		useSessionLogStore.setState({ byTerminal: { ...byTerminal, [terminalId]: next } });
	}
}

let backlog: Promise<void> | null = null;

/** Events from before this window opened, once. Only for terminals nothing
 *  live has been heard from yet: a live event is always newer. */
export function loadEarlierEvents(): Promise<void> {
	backlog ??= iykeFetch('/iyke/hooks/events')
		.then((res) => (res.ok ? res.json() : []))
		.then((events: unknown) => {
			if (!Array.isArray(events)) return;
			const earlier: Record<string, SessionLog> = {};
			for (const p of events as HookEventPayload[]) {
				const id = p?.ikenga_terminal_id;
				if (id) earlier[id] = nextLog(earlier[id] ?? NO_LOG, p);
			}
			useSessionLogStore.setState((s) => ({ byTerminal: { ...earlier, ...s.byTerminal } }));
		})
		.catch(() => {
			backlog = null;
		});
	return backlog;
}

/** Test seam. */
export function __resetSessionLogForTests(): void {
	backlog = null;
	useSessionLogStore.setState({ byTerminal: {} });
}
