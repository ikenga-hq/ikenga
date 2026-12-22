import { describe, expect, it } from 'vitest';
import { lineChange, NO_LOG, nextLog, type SessionLog, toolSubject } from './session-log';
import type { HookEventPayload } from './tool-call-feed';

const play = (...events: HookEventPayload[]) => events.reduce<SessionLog>(nextLog, NO_LOG);
const tool = (
	id: string,
	tool_name: string,
	tool_input: Record<string, unknown>,
	end = 'PostToolUse'
) =>
	[
		{ hook_event_name: 'PreToolUse', tool_use_id: id, tool_name, tool_input },
		{ hook_event_name: end, tool_use_id: id, tool_name, tool_input },
	] as HookEventPayload[];

describe('nextLog', () => {
	it('keeps the last prompt and the newest tools first, each once', () => {
		const log = play(
			{ hook_event_name: 'UserPromptSubmit', prompt: 'first' },
			...tool('1', 'Bash', { command: 'bun test\n--watch' }),
			{ hook_event_name: 'UserPromptSubmit', prompt: 'second' },
			...tool('2', 'Bash', { command: 'false' }, 'PostToolUseFailure'),
			{
				hook_event_name: 'PreToolUse',
				tool_use_id: '3',
				tool_name: 'Read',
				tool_input: { file_path: '/a' },
			}
		);
		expect(log.prompt).toBe('second');
		expect(log.tools.map((t) => [t.subject, t.status])).toEqual([
			['/a', 'running'],
			['false', 'failed'],
			['bun test', 'ok'],
		]);
	});

	it('sums a file’s edits, and says nothing about lines once it was written whole', () => {
		const edit = (id: string, old_string: string, new_string: string) =>
			tool(id, 'Edit', { file_path: '/a', old_string, new_string });
		expect(play(...edit('1', 'a\nb\nc', 'a\nx\ny\nc'), ...edit('2', 'q', '')).files).toEqual([
			{ path: '/a', lines: { added: 2, removed: 2 } },
		]);
		expect(
			play(
				...edit('1', 'a', 'b'),
				...tool('2', 'Write', { file_path: '/a', content: 'x' }),
				...edit('3', 'x', 'y')
			).files
		).toEqual([{ path: '/a', lines: null }]);
	});

	it('counts no file for a read, or for an edit that failed', () => {
		expect(play(...tool('1', 'Read', { file_path: '/a' })).files).toEqual([]);
		expect(
			play(
				...tool(
					'1',
					'Edit',
					{ file_path: '/a', old_string: 'a', new_string: 'b' },
					'PostToolUseFailure'
				)
			).files
		).toEqual([]);
	});
});

it('lineChange compares by line, ignoring what stayed', () => {
	expect(lineChange('a\nb', 'a\nb')).toEqual({ added: 0, removed: 0 });
	expect(lineChange('', 'a\nb')).toEqual({ added: 2, removed: 0 });
	expect(lineChange('a\na', 'a')).toEqual({ added: 0, removed: 1 });
});

it('toolSubject is one line, and empty when nothing says', () => {
	expect(toolSubject({ pattern: 'foo', path: '/src' })).toBe('/src');
	expect(toolSubject({ whatever: 1 })).toBe('');
});
