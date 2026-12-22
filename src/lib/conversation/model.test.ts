import { describe, expect, it } from 'vitest';

import type { ChatEvent } from '@/lib/tauri-cmd';

import {
	conversationFromEvents,
	conversationFromRun,
	toolOutputText,
	toolSummary,
	userTurnText,
} from './model';

const ev = (e: unknown) => e as ChatEvent;

const EVENTS = [
	ev({ kind: 'session_init', sessionId: 's' }),
	ev({ kind: 'user_text', text: 'Fix it' }),
	ev({ kind: 'thinking', delta: '' }),
	ev({ kind: 'text', delta: 'Looking.' }),
	ev({ kind: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ls\n -la' } }),
	ev({ kind: 'tool_use', id: 'b', name: 'Read', input: { file_path: '/w/x.ts' } }),
	ev({ kind: 'tool_result', id: 'a', output: 'x.ts', isError: false }),
	ev({ kind: 'tool_result', id: 'b', output: [{ type: 'text', text: 'no' }], isError: true }),
	ev({ kind: 'text', delta: 'Done.' }),
];

describe('conversationFromEvents', () => {
	it('groups back-to-back calls and pairs their results', () => {
		const items = conversationFromEvents(EVENTS);
		expect(items.map((i) => i.kind)).toEqual(['user', 'assistant', 'tools', 'assistant']);
		expect(items[2]).toMatchObject({
			calls: [
				{ name: 'Bash', summary: 'ls -la', output: 'x.ts', state: 'ok' },
				{ name: 'Read', summary: '/w/x.ts', output: 'no', state: 'error' },
			],
		});
	});

	it('keeps a result whose call is before the window, and unique keys for repeats', () => {
		const items = conversationFromEvents([
			ev({ kind: 'tool_result', id: 'z', output: 'late', isError: false }),
			ev({ kind: 'user_text', text: 'go' }),
			ev({ kind: 'user_text', text: 'go' }),
		]);
		expect(items[0]).toMatchObject({ kind: 'tools', calls: [{ output: 'late' }] });
		expect(new Set(items.map((i) => i.key)).size).toBe(3);
	});

	it('gives a turn the same key when the window slides', () => {
		expect(conversationFromEvents(EVENTS).at(-1)?.key).toBe(
			conversationFromEvents(EVENTS.slice(4)).at(-1)?.key
		);
	});
});

describe('userTurnText', () => {
	it('reads slash commands, and drops local output and reminders', () => {
		expect(
			userTurnText('<command-name>/review</command-name><command-args>12</command-args>')
		).toBe('/review 12');
		expect(userTurnText('<local-command-stdout>ok</local-command-stdout>')).toBeNull();
		expect(userTurnText('hi<system-reminder>x</system-reminder>')).toBe('hi');
	});
});

describe('tool text', () => {
	it('summarises known inputs only', () => {
		expect(toolSummary({ foo: 1 })).toBe('');
		expect(toolSummary({ command: 'x'.repeat(300) }).length).toBe(121);
	});
	it('names blocks that are not text', () => {
		expect(toolOutputText([{ type: 'text', text: 'a' }, { type: 'image' }])).toBe('a\n[image]');
	});
});

describe('conversationFromRun', () => {
	it('does not show the prompt echo as a reply', () => {
		expect(conversationFromRun({ runId: 'r', prompt: 'p', output: 'p' })).toHaveLength(1);
		expect(conversationFromRun({ runId: 'r', prompt: 'p', output: 'out' })).toHaveLength(2);
	});
});
