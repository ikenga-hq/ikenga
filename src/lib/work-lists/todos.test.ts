import { describe, expect, it } from 'vitest';
import type { Todo } from '@/lib/iyke/memory';
import { nextTodos, readTodos } from './todos';
import { dayAndTime, errorText, onDay, writerName } from './words';

const todo = (id: string, more: Partial<Todo> = {}): Todo => ({
	id,
	scope: 'project:p',
	title: id,
	body: null,
	status: 'open',
	tags: [],
	blocker_id: null,
	assignee: null,
	created_at: 1,
	updated_at: 1,
	completed_at: null,
	...more,
});
const groups = (todos: Todo[]) =>
	Object.fromEntries(readTodos(todos).map((v) => [v.todo.id, v.group]));

describe('readTodos', () => {
	it('an open to-do that waits for an unfinished one is blocked, until that is over', () => {
		const wait = todo('b', { blocker_id: 'a' });
		expect(groups([todo('a'), wait])).toEqual({ a: 'open', b: 'blocked' });
		for (const status of ['done', 'cancelled'] as const) {
			expect(groups([todo('a', { status }), wait]).b).toBe('open');
		}
		const [a] = readTodos([todo('a', { updated_at: 5 }), wait]);
		expect(a).toMatchObject({ holdsUp: 1, waitsFor: null });
	});

	it('one waiting for something not in the list says so instead of guessing', () => {
		const [v] = readTodos([todo('b', { blocker_id: 'elsewhere' })]);
		expect(v).toMatchObject({ group: 'open', waitsFor: null, waitsForUnknown: true });
	});

	it('two that wait for each other, and a status from the future, still show', () => {
		expect(groups([todo('a', { blocker_id: 'b' }), todo('b', { blocker_id: 'a' })])).toEqual({
			a: 'blocked',
			b: 'blocked',
		});
		expect(groups([todo('a', { status: 'someday' as never })])).toEqual({ a: 'open' });
	});

	it('next: under way, then free to start, then waiting, never finished', () => {
		const views = readTodos([
			todo('blocked', { status: 'blocked' }),
			todo('done', { status: 'done' }),
			todo('open'),
			todo('doing', { status: 'in_progress' }),
		]);
		expect(nextTodos(views).map((v) => v.todo.id)).toEqual(['doing', 'open', 'blocked']);
	});
});

it('words', () => {
	expect([writerName('you'), writerName(' '), writerName(null), writerName('@lead')]).toEqual([
		'you',
		null,
		null,
		'@lead',
	]);
	const now = new Date(2026, 11, 22, 14, 0).getTime();
	const at = (d: number, h: number) => new Date(2026, 11, d, h, 5).getTime();
	expect(dayAndTime(at(22, 9), now)).toMatch(/^Today, 0?9:05/);
	expect(dayAndTime(at(21, 23), now)).toMatch(/^Yesterday, /);
	expect(onDay(at(21, 23), now)).toMatch(/^yesterday, /);
	expect(dayAndTime(at(23, 1), now)).toMatch(/^Tomorrow, /);
	expect(errorText(new TypeError('Failed to fetch'))).toBe('Ikenga’s local service didn’t answer.');
});
