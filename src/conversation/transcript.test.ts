import { expect, it } from 'vitest';
import type { ChatEvent } from '@/lib/tauri-cmd';
import { turnsFromRun, turnsFromTranscript } from './transcript';

it('reads a Claude transcript as turns', () => {
	const events: ChatEvent[] = [
		{ kind: 'session_init', sessionId: 's', model: null, cwd: '/p' },
		{ kind: 'user_text', text: 'Fix it' },
		{ kind: 'thinking', delta: 'hm' },
		{ kind: 'text', delta: 'One.' },
		{ kind: 'text', delta: 'Two.' },
		{
			kind: 'tool_use',
			id: '1',
			name: 'Edit',
			input: { file_path: '/p/a', old_string: 'x', new_string: 'y' },
		},
		{ kind: 'tool_result', id: '1', output: [{ type: 'text', text: 'ok' }], isError: false },
		{ kind: 'user_text', text: '<system-reminder>x</system-reminder>' },
		{ kind: 'user_text', text: 'Thanks' },
		{ kind: 'tool_use', id: '2', name: 'Bash', input: { command: 'ls' } },
	];
	const [a, b] = turnsFromTranscript(events, true);
	expect(a.prompt?.text).toBe('Fix it');
	expect(a.items.map((i) => i.type)).toEqual(['reasoning', 'text', 'text', 'edit']);
	expect(a.items[3]).toMatchObject({
		step: { state: 'done', diffs: [{ oldText: 'x', newText: 'y' }] },
	});
	expect(a.end).toMatchObject({ reason: 'end_turn', durationMs: null });
	expect(b.end).toBeNull();
	expect(turnsFromTranscript(events, false)[1].end).not.toBeNull();
});

it('reads a run known by its text', () => {
	const [t] = turnsFromRun({ runId: 'r', prompt: 'Do it', output: 'Done.' }, false);
	expect(t.prompt?.text).toBe('Do it');
	expect(t.items).toMatchObject([{ type: 'text', text: 'Done.', streaming: false }]);
});
