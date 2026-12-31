// Conversations the server doesn't own, drawn by the same timeline: a Claude
// transcript (a session in a terminal), or a one-off run known by its prompt
// and its output. Read only. `lib/conversation/use-conversation` reads both.

import { useMemo } from 'react';

import { conversationFromRun, toolOutputText, userTurnText } from '@/lib/conversation/model';
import type { ChatEvent } from '@/lib/tauri-cmd';
import type { SessionEvent, SessionEventMessage } from '@/lib/transport/chat-client';
import type { SessionActions, SessionView, TimelineProps, Turn } from './contract';
import { turnsFromEvents } from './model';
import { Timeline } from './timeline';

/** As `tool_kind` in `server/shared/session_host/claude.rs`. */
const KINDS: Record<string, string> = {
	Read: 'read',
	Write: 'edit',
	Edit: 'edit',
	MultiEdit: 'edit',
	NotebookEdit: 'edit',
	Bash: 'execute',
	BashOutput: 'execute',
	KillShell: 'execute',
	Glob: 'search',
	Grep: 'search',
	WebSearch: 'search',
	WebFetch: 'fetch',
	Task: 'think',
	Agent: 'think',
};

/** As `tool_diffs` there. */
function diffsOf(tool: string, input: Record<string, unknown>): object[] {
	const path = input.file_path;
	if (typeof path !== 'string') return [];
	const edits =
		tool === 'Edit'
			? [input]
			: tool === 'MultiEdit' && Array.isArray(input.edits)
				? (input.edits as Record<string, unknown>[])
				: [];
	if (tool === 'Write' && typeof input.content === 'string') {
		return [{ type: 'diff', path, oldText: null, newText: input.content }];
	}
	return edits
		.filter((e) => typeof e?.old_string === 'string' && typeof e.new_string === 'string')
		.map((e) => ({ type: 'diff', path, oldText: e.old_string, newText: e.new_string }));
}

/** A transcript has no times and doesn't say where a turn ends: each prompt
 *  ends the one before, and a time of 0 means "not known". */
export function turnsFromTranscript(events: readonly ChatEvent[], live: boolean): Turn[] {
	const out: SessionEventMessage[] = [];
	const put = (event: SessionEvent) =>
		out.push({ type: 'event', seq: out.length + 1, time: 0, event });
	let turn = 0;
	const end = () => {
		if (out.length) put({ type: 'turn_ended', reason: 'end_turn' });
	};
	for (const e of events) {
		switch (e.kind) {
			case 'user_text': {
				const text = userTurnText(e.text);
				if (!text) break;
				end();
				put({ type: 'turn_started', turn_id: `transcript:${turn++}` });
				put({ type: 'user_message', content: [{ type: 'text', text }] });
				break;
			}
			case 'text':
			case 'thinking':
				if (!e.delta.trim()) break;
				put({
					sessionUpdate: e.kind === 'text' ? 'agent_message_chunk' : 'agent_thought_chunk',
					content: { type: 'text', text: e.delta },
					// Each is a whole block, never a piece of one.
					messageId: `${e.messageId ?? ''}:${out.length}`,
				});
				break;
			case 'tool_use': {
				const input = (e.input && typeof e.input === 'object' ? e.input : {}) as Record<
					string,
					unknown
				>;
				put({
					sessionUpdate: 'tool_call',
					toolCallId: e.id,
					title: e.name,
					kind: KINDS[e.name] ?? 'other',
					content: diffsOf(e.name, input),
					rawInput: input,
					_meta: {
						ikenga: {
							toolName: e.name,
							...(e.parentToolUseId ? { parentToolUseId: e.parentToolUseId } : {}),
						},
					},
				});
				break;
			}
			case 'tool_result':
				put({
					sessionUpdate: 'tool_call_update',
					toolCallId: e.id,
					status: e.isError ? 'failed' : 'completed',
					content: [{ type: 'content', content: { type: 'text', text: toolOutputText(e.output) } }],
				});
				break;
			default:
				break;
		}
	}
	if (!live) end();
	return turnsFromEvents(out, 'claude-code');
}

/** A run of any engine, from its prompt and its text output. */
export function turnsFromRun(
	run: { runId: string; prompt?: string | null; output?: string | null },
	live: boolean
): Turn[] {
	const events: ChatEvent[] = conversationFromRun(run).flatMap((item): ChatEvent[] =>
		item.kind === 'user'
			? [{ kind: 'user_text', text: item.text }]
			: item.kind === 'assistant'
				? [{ kind: 'text', delta: item.text }]
				: []
	);
	return turnsFromTranscript(events, live);
}

const nothing = () => {};
const never = async () => {};
const NO_ACTIONS: SessionActions = {
	send: nothing,
	unqueue: nothing,
	releaseQueue: nothing,
	stop: nothing,
	prepare: nothing,
	decide: never,
	answer: nothing,
	setModel: nothing,
	setEffort: nothing,
	switchEngine: nothing,
	setMode: nothing,
	rename: never,
	archive: never,
	openTerminal: async () => null,
	takeBack: never,
	remove: never,
};

export function TranscriptTimeline({
	id,
	engine,
	cwd,
	turns,
	live,
	hasEarlier = false,
	onShowEarlier,
	touch,
	onOpenFiles,
}: {
	/** The run's or the session's id. */
	id: string;
	engine: string;
	cwd: string | null;
	turns: Turn[];
	live: boolean;
	hasEarlier?: boolean;
	onShowEarlier?: () => void;
} & Pick<TimelineProps, 'touch' | 'onOpenFiles'>) {
	const view = useMemo<SessionView>(
		() => ({
			session: {
				id,
				engine_id: engine,
				title: null,
				cwd: cwd ?? '',
				project_id: null,
				model: null,
				mode: 'default',
				state: live ? 'running' : 'idle',
				error: null,
				started_at: null,
				last_seen_at: null,
				archived_at: null,
			},
			state: live ? 'running' : 'idle',
			turnStartedAt: null,
			terminal: null,
			turns,
			queue: [],
			held: null,
			capabilities: null,
			can: { send: false, set_mode: false, reason: 'view_only' },
			problem: null,
			hasEarlier,
			loadEarlier: async () => onShowEarlier?.(),
			sending: [],
			refused: null,
			actions: NO_ACTIONS,
		}),
		[id, engine, cwd, turns, live, hasEarlier, onShowEarlier]
	);
	return <Timeline view={view} touch={touch} onOpenFiles={onOpenFiles} />;
}
