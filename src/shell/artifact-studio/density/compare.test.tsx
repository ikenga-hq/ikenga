// Compare: what is different, and taking a version into use without losing
// anything. The disk is played here, with `fs_rename`'s rule.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	disk: new Map<string, string>(),
	watch: [] as (() => unknown)[],
	reads: 0,
	failRename: 0,
	show: vi.fn(),
	/** What the app's own data holds: id → page, contents. */
	copies: new Map<string, { page: string; text: string }>(),
	keepFails: null as string | null,
	mayNot: {} as Record<string, string>,
}));
const PATHS = ['/p/a.html', '/p/a-v2.html', '/p/a-v3.html'] as const;
const nameOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	pageCopyKeep: async (root: string, page: string) => {
		if (h.keepFails) throw new Error(h.keepFails);
		const id = `c${h.copies.size + 1}-${Math.random()}`;
		h.copies.set(id, { page, text: h.disk.get(`${root}/${page}`) as string });
		return id;
	},
	pageCopyPutBack: async (root: string, id: string, name: string) => {
		if (h.disk.has(`${root}/${name}`)) throw new Error(`already exists: ${name}`);
		h.disk.set(`${root}/${name}`, h.copies.get(id)?.text ?? '');
		return name;
	},
	changesCopies: async () =>
		[...h.copies].reverse().map(([id, c]) => ({
			id,
			at: 1,
			why: 'swapped',
			who: [],
			files: [c.page],
			bytes: 5,
			restoredAt: null,
			until: Date.now() + 59 * 86_400_000,
		})),
	changesDeleteCopies: async (_: string, ids: string[]) => {
		for (const id of ids) h.copies.delete(id);
		return [];
	},
	fsRead: async (p: string) => {
		h.reads++;
		const s = h.disk.get(p);
		if (s === undefined) throw new Error(`not found: ${p}`);
		return { bytes: Array.from(new TextEncoder().encode(s)), mime: 'text/html' };
	},
	fsList: async (dir: string) =>
		dir !== '/p'
			? []
			: [...h.disk].map(([path, s]) => ({
					path,
					name: nameOf(path),
					isDir: false,
					size: s.length,
					modifiedMs: 1,
				})),
	fsRename: async (from: string, name: string, dir = '/p') => {
		const to = `${dir}/${name}`;
		if (h.failRename > 0 && --h.failRename === 0) throw new Error('disk is full');
		if (h.disk.has(to)) throw new Error(`destination exists: ${to}`);
		h.disk.set(to, h.disk.get(from) as string);
		h.disk.delete(from);
		return to;
	},
	fsWatch: async () => 'w',
	fsUnwatch: async () => {},
	fsListenWatch: async (_: string, cb: () => unknown) => {
		h.watch.push(cb);
		return () => {};
	},
	commentList: async () => [],
}));
vi.mock('@/lib/panes/pane-store', () => ({
	usePaneStore: (pick: (s: unknown) => unknown) =>
		pick({ replaceActiveViewAndPushHistory: h.show }),
}));
vi.mock('../renderers', () => ({
	pickRenderer: () => ({
		Component: (p: { unsaved?: { text: string | null } }) => (
			<i>shows {p.unsaved?.text ?? 'file'}</i>
		),
	}),
}));
vi.mock('@/shell/automations/use-access', () => ({
	useMayNot: () => (cmd: string) => h.mayNot[cmd] ?? null,
}));
vi.mock('@/shell/companion/seat-roster', () => ({
	useSeatRoster: () => ({ seats: [], unseated: [] }),
}));
vi.mock('@/shell/companion/session-state', () => ({
	useSessionStates: () => ({ of: () => ({ group: 'quiet' }), now: 0 }),
}));

import { useEditingStore } from '@/lib/editing/editing-store';
import { installPersonOnly } from '@/lib/person-only';
import { KeptCopy } from '../kept-copy';
import { StudioCompare } from './compare';

const user = userEvent.setup();
const show = (a: string, b: string) =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<StudioCompare paneId="p1" a={a} b={b} />
		</QueryClientProvider>
	);
const read = (p: string) => h.disk.get(p);
const useIt = () => screen.findByRole('button', { name: 'Use this version' });

beforeEach(() => {
	h.disk = new Map(PATHS.map((p) => [p, `<h1>${nameOf(p)}</h1>`]));
	h.watch = [];
	h.failRename = 0;
	h.copies = new Map();
	h.keepFails = null;
	h.mayNot = {};
	h.show.mockReset();
	useEditingStore.setState({ sessions: {} });
});
afterEach(cleanup);

it.each([
	['/p/a.html', '/p/a-v2.html', 'On the right'],
	['/p/a-v2.html', '/p/a.html', 'On the left'],
])('offers "Use this version" only on the version of the page in use (%s, %s)', async (a, b, at) => {
	show(a, b);
	expect(within(screen.getByRole('region', { name: at })).getByText('a-v2')).toBeTruthy();
	expect(
		await within(screen.getByRole('region', { name: at })).findByRole('button', {
			name: 'Use this version',
		})
	).toBeTruthy();
	expect(screen.getAllByRole('button', { name: 'Use this version' })).toHaveLength(1);
});

it('two numbered versions have no such button', async () => {
	show('/p/a-v2.html', '/p/a-v3.html');
	await screen.findByText(/a-v2.html” is/);
	expect(screen.queryByRole('button', { name: 'Use this version' })).toBeNull();
});

it('a click by an agent swaps nothing', async () => {
	const off = installPersonOnly();
	show('/p/a.html', '/p/a-v2.html');
	(await useIt()).click();
	await new Promise((r) => setTimeout(r, 50));
	expect(read('/p/a.html')).toBe('<h1>a.html</h1>');
	off();
});

it('swaps the two, and Undo swaps them back', async () => {
	show('/p/a.html', '/p/a-v2.html');
	await user.click(await useIt());
	await waitFor(() => expect(read('/p/a.html')).toBe('<h1>a-v2.html</h1>'));
	expect(read('/p/a-v2.html')).toBe('<h1>a.html</h1>');
	expect(h.disk.size).toBe(3);
	await user.click(await screen.findByRole('button', { name: 'Undo' }));
	await waitFor(() => expect(read('/p/a.html')).toBe('<h1>a.html</h1>'));
	expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
});

it('Undo does nothing once an agent has written to either, and says which', async () => {
	show('/p/a.html', '/p/a-v2.html');
	await user.click(await useIt());
	await screen.findByRole('button', { name: 'Undo' });
	h.disk.set('/p/a.html', 'the agent’s');
	await user.click(screen.getByRole('button', { name: 'Undo' }));
	expect(await screen.findByText(/Not undone\. a\.html changed since/)).toBeTruthy();
	expect(read('/p/a.html')).toBe('the agent’s');
	expect(read('/p/a-v2.html')).toBe('<h1>a.html</h1>');
});

it('is off while either has unsaved edits, and says which', async () => {
	show('/p/a.html', '/p/a-v2.html');
	act(() =>
		useEditingStore
			.getState()
			.upsert('k', { path: '/p/a.html', paneId: 'p9', mounted: true, dirty: true })
	);
	expect(await screen.findByText('a has unsaved edits. Save or discard them first.')).toBeTruthy();
	await user.click(await useIt());
	expect(read('/p/a.html')).toBe('<h1>a.html</h1>');
});

it('a swap that fails leaves both names as they were', async () => {
	show('/p/a.html', '/p/a-v2.html');
	const button = await useIt();
	h.failRename = 2;
	await user.click(button);
	expect(await screen.findByText(/The names weren’t swapped\. disk is full/)).toBeTruthy();
	expect([...h.disk.keys()].sort()).toEqual([...PATHS].sort());
});

it('an interrupted swap is said, and put right without replacing anything', async () => {
	// After the first rename: nothing is in use.
	h.disk = new Map([
		['/p/.a.html.swap-1000', 'main'],
		['/p/a-v2.html', 'v2'],
		['/p/a-v3.html', 'v3'],
	]);
	show('/p/a-v2.html', '/p/a-v3.html');
	await user.click(await screen.findByRole('button', { name: 'Put it back as a.html' }));
	await waitFor(() => expect(read('/p/a.html')).toBe('main'));
	cleanup();

	// After the second: the version is in use, and the old page is hidden.
	h.disk = new Map([
		['/p/.a.html.swap-1000', 'main'],
		['/p/a.html', 'v2'],
		['/p/a-v3.html', 'v3'],
	]);
	show('/p/a.html', '/p/a-v3.html');
	await user.click(await screen.findByRole('button', { name: 'Keep it as a version' }));
	await waitFor(() => expect(read('/p/a-v2.html')).toBe('main'));
	expect(read('/p/a.html')).toBe('v2');
	expect(h.disk.size).toBe(3);
});

it('a swap under way isn’t called interrupted', async () => {
	h.disk.set(`/p/.a.html.swap-${Date.now()}`, 'main');
	show('/p/a-v2.html', '/p/a-v3.html');
	await screen.findByText(/a-v2.html” is/);
	expect(screen.queryByText(/was interrupted/)).toBeNull();
});

it('the differences follow the files, and one that can’t be read isn’t "the same"', async () => {
	show('/p/a.html', '/p/a-v2.html');
	expect(await screen.findByText(/“a\.html” is “a-v2\.html” in a-v2/)).toBeTruthy();
	h.disk.set('/p/a.html', '<h1>a-v2.html</h1>');
	await act(async () => {
		for (const cb of h.watch) await cb();
	});
	expect(
		await screen.findByText('Nothing. The two files are the same.', {}, { timeout: 3_000 })
	).toBeTruthy();
	h.disk.delete('/p/a.html');
	await act(async () => {
		for (const cb of h.watch) await cb();
	});
	expect(await screen.findByText(/Couldn’t compare them/, {}, { timeout: 3_000 })).toBeTruthy();
	expect(screen.queryByText(/are the same/)).toBeNull();
});

const kept = () => [...h.copies.values()].map((c) => [c.page, c.text]);

it('keeps one copy of the page that was in use, which an agent can’t write over', async () => {
	h.copies.set('older', { page: 'a.html', text: 'older' });
	h.copies.set('other page', { page: 'b.html', text: 'b' });
	show('/p/a.html', '/p/a-v2.html');
	await user.click(await useIt());
	expect(await screen.findByText(/A copy of the earlier a is kept/)).toBeTruthy();
	await waitFor(() =>
		expect(kept()).toEqual([
			['b.html', 'b'],
			['a.html', '<h1>a.html</h1>'],
		])
	);
	h.disk.set('/p/a-v2.html', 'the agent’s');
	h.disk.set('/p/a.html', 'the agent’s');
	expect(kept()).toHaveLength(2);
});

it('Undo works without the copy, and leaves it alone', async () => {
	show('/p/a.html', '/p/a-v2.html');
	await user.click(await useIt());
	await user.click(await screen.findByRole('button', { name: 'Undo' }));
	await waitFor(() => expect(read('/p/a.html')).toBe('<h1>a.html</h1>'));
	expect(kept()).toEqual([['a.html', '<h1>a.html</h1>']]);

	await user.click(await useIt());
	await screen.findByRole('button', { name: 'Undo' });
	h.copies.clear();
	await user.click(screen.getByRole('button', { name: 'Undo' }));
	await waitFor(() => expect(read('/p/a.html')).toBe('<h1>a.html</h1>'));
});

it('no copy, no swap: the reason is said', async () => {
	h.keepFails = 'the copy could not be saved: No space left on device';
	h.copies.set('older', { page: 'a.html', text: 'older' });
	show('/p/a.html', '/p/a-v2.html');
	await user.click(await useIt());
	expect(
		await screen.findByText(/weren’t swapped\. the copy could not be saved: No space/)
	).toBeTruthy();
	expect(read('/p/a.html')).toBe('<h1>a.html</h1>');
	expect(kept()).toEqual([['a.html', 'older']]);
});

it('a swap that breaks off after the copy keeps the older copy too', async () => {
	h.copies.set('older', { page: 'a.html', text: 'older' });
	show('/p/a.html', '/p/a-v2.html');
	const button = await useIt();
	h.failRename = 1;
	await user.click(button);
	await screen.findByText(/weren’t swapped/);
	expect(kept()).toEqual([
		['a.html', 'older'],
		['a.html', '<h1>a.html</h1>'],
	]);
});

it('a member’s swap never deletes a copy; who may not write can’t swap', async () => {
	h.mayNot = { changes_delete_copies: 'Only the owner can do this.' };
	h.copies.set('older', { page: 'a.html', text: 'older' });
	show('/p/a.html', '/p/a-v2.html');
	await user.click(await useIt());
	await screen.findByRole('button', { name: 'Undo' });
	expect(kept().map(([, text]) => text)).toEqual(['older', '<h1>a.html</h1>']);
	cleanup();

	h.mayNot = { page_copy_keep: 'You can only look at this project.' };
	show('/p/a.html', '/p/a-v2.html');
	expect(await screen.findByText('You can only look at this project.')).toBeTruthy();
	const before = read('/p/a.html');
	await user.click(await useIt());
	expect(read('/p/a.html')).toBe(before);
	expect(kept()).toHaveLength(2);
});

it('put back: a new version, never over one that is there; deleting asks first', async () => {
	h.copies.set('c', { page: 'a.html', text: 'the old page' });
	const place = { root: '/p', rel: 'a.html', inProject: true };
	const { rerender } = render(<div />);
	const client = new QueryClient();
	rerender(
		<QueryClientProvider client={client}>
			<KeptCopy place={place} now={2} />
		</QueryClientProvider>
	);
	await user.click(await screen.findByRole('button', { name: 'Put it back' }));
	await waitFor(() => expect(read('/p/a-v4.html')).toBe('the old page'));
	for (const p of PATHS) expect(read(p)).toBe(`<h1>${nameOf(p)}</h1>`);
	await waitFor(() =>
		expect((screen.getByRole('button', { name: 'Delete…' }) as HTMLButtonElement).disabled).toBe(
			false
		)
	);
	await user.click(screen.getByRole('button', { name: 'Delete…' }));
	expect(kept()).toHaveLength(1);
	await user.click(await screen.findByRole('button', { name: 'Delete copy' }));
	await waitFor(() => expect(kept()).toHaveLength(0));
});

it('while an agent keeps saving, they are compared once it stops', async () => {
	show('/p/a.html', '/p/a-v2.html');
	await screen.findByText(/“a\.html” is “a-v2\.html” in a-v2/);
	h.reads = 0;
	for (let i = 0; i < 6; i++) {
		h.disk.set('/p/a.html', `<h1>Save ${i}</h1>`);
		h.watch[0]?.();
		await new Promise((r) => setTimeout(r, 300));
	}
	expect(h.reads).toBe(0);
	expect(await screen.findByText(/“Save 5” is/, {}, { timeout: 3_000 })).toBeTruthy();
	expect(h.reads).toBe(1);
}, 10_000);

it('a page with unsaved edits is shown and compared with them, and one that another pane edits as saved', async () => {
	const meta = { eol: '\n' as const, bom: false };
	useEditingStore.getState().upsert('p1\0/p/a.html', {
		path: '/p/a.html',
		paneId: 'p1',
		dirty: true,
		stash: { draft: '<h1>typed</h1>', base: '', meta },
	});
	useEditingStore
		.getState()
		.upsert('p2\0/p/a-v2.html', { path: '/p/a-v2.html', paneId: 'p2', mounted: true, dirty: true });
	show('/p/a.html', '/p/a-v2.html');
	expect(await screen.findByText('“typed” is “a-v2.html” in a-v2')).toBeTruthy();
	const left = within(screen.getByRole('region', { name: 'On the left' }));
	expect(left.getByText('shows <h1>typed</h1>')).toBeTruthy();
	expect(left.getByText(/With your unsaved edits/)).toBeTruthy();
	const right = within(screen.getByRole('region', { name: 'On the right' }));
	expect(right.getByText('shows file')).toBeTruthy();
	expect(right.getByText(/As saved: it has unsaved edits in another pane/)).toBeTruthy();
});
