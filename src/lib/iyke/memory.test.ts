import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('./client', () => ({ iykeFetch: h.fetch }));
vi.mock('@/lib/transport', () => ({ listen: vi.fn() }));

import { BridgeError, ChangedError, type Todo, updateTodo, writeScratchpad } from './memory';

const sent = () => JSON.parse(h.fetch.mock.calls[0]![1].body);
beforeEach(() => {
	h.fetch.mockReset();
	h.fetch.mockResolvedValue(new Response('{}'));
});

it('a scratchpad save signs itself and names the version it was typed over', async () => {
	await writeScratchpad('n', 'text', 'project:p', 42);
	expect(sent()).toEqual({
		scope: 'project:p',
		name: 'n',
		body: 'text',
		by: 'you',
		if_updated_at: 42,
	});
});

it('a to-do change says what the person saw, for the fields it sets only', async () => {
	const seen = { id: 't', title: 'T', status: 'open', assignee: null } as Todo;
	await updateTodo(seen, { status: 'done', assignee: '@lead' });
	expect(sent()).toEqual({
		id: 't',
		status: 'done',
		assignee: '@lead',
		by: 'you',
		expect: { status: 'open', assignee: null },
	});
});

it('tells "someone changed it" from every other refusal', async () => {
	const current = { body: 'theirs' };
	h.fetch.mockResolvedValueOnce(
		new Response(JSON.stringify({ error: 'changed', message: 'm', current }), { status: 409 })
	);
	const e = await writeScratchpad('n', 'x', 's', 1).catch((x) => x);
	expect(e).toBeInstanceOf(ChangedError);
	expect(e.current).toEqual(current);

	for (const [status, body] of [
		[409, 'plain conflict'],
		[413, 'body > 1 MB'],
	] as const) {
		h.fetch.mockResolvedValueOnce(new Response(body, { status }));
		const other = await writeScratchpad('n', 'x', 's', 1).catch((x) => x);
		expect(other).toBeInstanceOf(BridgeError);
		expect(other).not.toBeInstanceOf(ChangedError);
		expect(other.message).toBe(body);
	}
});
