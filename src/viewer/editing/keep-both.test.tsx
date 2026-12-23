// Keeping both versions: whatever fails, and whenever it is saved over, each of
// them is still somewhere.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEditingStore } from '@/lib/editing/editing-store';
import { useShellStore } from '@/lib/shell/shell-store';

const PATH = '/w/round.ts';
const MINE = '/w/round.mine.ts';
const THEIRS = '/w/round.review.ts';
const h = vi.hoisted(() => ({
	disk: new Map<string, string>(),
	/** Before a write to this path: `throw` to fail it. */
	before: null as null | ((path: string) => void),
	by: null as unknown,
	order: [] as string[],
	ignored: [] as string[],
}));
vi.mock('@/lib/tauri-cmd', async (actual) => ({
	...(await actual<object>()),
	fsRead: vi.fn(async (path: string) => {
		const text = h.disk.get(path);
		if (text === undefined) throw new Error('not found');
		return { bytes: [...new TextEncoder().encode(text)], mime: '', print: `p:${text}` };
	}),
	fsWriteText: vi.fn(async (path: string, text: string, expect?: string) => {
		h.before?.(path);
		const now = h.disk.get(path);
		if (expect === '-' ? now !== undefined : expect !== `p:${now}`) {
			return { outcome: now === undefined ? 'missing' : 'changed' };
		}
		h.disk.set(path, text);
		h.order.push(path);
		return { outcome: 'saved', print: `p:${text}` };
	}),
	fsKind: vi.fn(async (path: string) => (h.disk.has(path) ? 'file' : 'missing')),
	fsIgnored: vi.fn(async (_: string, names: string[]) => names.map((n) => h.ignored.includes(n))),
	fsStat: vi.fn(async () => ({ size: 1, isDir: false, modifiedMs: Date.now(), mime: '' })),
	fsTrash: vi.fn(async (path: string) => void h.disk.delete(path)),
	fsWatch: vi.fn(async () => 'w1'),
	fsListenWatch: vi.fn(async () => () => {}),
	fsUnwatch: vi.fn(async () => {}),
	changesLastBy: vi.fn(async () => h.by),
}));

import { FileNotices } from './file-notices';
import { useTextDocument } from './use-text-document';

beforeEach(() => {
	h.disk.clear();
	h.before = null;
	h.by = null;
	h.order = [];
	h.ignored = [];
	localStorage.clear();
	useEditingStore.setState({ sessions: {} });
	useShellStore.setState({ projects: [{ id: 'w', name: 'w', root_path: '/w' }] as never });
});
afterEach(cleanup);

async function inConflict(theirs = 'theirs\n') {
	h.disk.set(PATH, 'base\n');
	const { result } = renderHook(() => useTextDocument({ path: PATH, paneId: 'p' }));
	await waitFor(() => expect(result.current.load.kind).toBe('ready'));
	act(() => result.current.startEdit());
	act(() => result.current.setDraft('mine\n'));
	h.disk.set(PATH, theirs);
	await act(() => result.current.save());
	expect(result.current.conflict?.kind).toBe('changed');
	return result;
}

const keepBoth = (
	doc: Awaited<ReturnType<typeof inConflict>>,
	use: 'mine' | 'theirs',
	at: string
) => act(() => doc.current.keepBoth(use, at));

describe('use theirs, keep mine', () => {
	it('writes the copy, then shows theirs', async () => {
		const doc = await inConflict();
		expect(await keepBoth(doc, 'theirs', MINE)).toBe('done');
		expect(Object.fromEntries(h.disk)).toEqual({ [PATH]: 'theirs\n', [MINE]: 'mine\n' });
		expect(doc.current.draft).toBe('theirs\n');
		expect(doc.current.conflict).toBeNull();
		expect(doc.current.dirty).toBe(false);
		expect(doc.current.other).toEqual({ path: MINE, whose: 'mine' });
	});

	it('changes nothing when the name is taken, or the copy can’t be written', async () => {
		const doc = await inConflict();
		h.disk.set(MINE, 'someone’s\n');
		expect(await keepBoth(doc, 'theirs', MINE)).toBe('taken');
		h.before = () => {
			throw new Error('disk full');
		};
		expect(await keepBoth(doc, 'theirs', '/w/x.ts')).toBe('failed');
		expect(h.disk.get(MINE)).toBe('someone’s\n');
		expect(doc.current.draft).toBe('mine\n');
		expect(doc.current.conflict).toEqual({ kind: 'changed', theirs: 'theirs\n' });
		expect(doc.current.saveState).toEqual({ kind: 'error', message: 'disk full' });
		expect(doc.current.other).toBeNull();
	});

	it('keeps what is typed while the copy is written', async () => {
		const doc = await inConflict();
		h.before = () => {
			h.before = null;
			act(() => doc.current.setDraft('mine, and more\n'));
		};
		await keepBoth(doc, 'theirs', MINE);
		expect(h.disk.get(MINE)).toBe('mine, and more\n');
		expect(doc.current.draft).toBe('theirs\n');
	});
});

describe('use mine, keep theirs', () => {
	it('writes the copy first, byte for byte, then mine', async () => {
		const doc = await inConflict('\uFEFFtheirs\r\nmixed\n');
		await keepBoth(doc, 'mine', THEIRS);
		expect(h.order).toEqual([THEIRS, PATH]);
		expect(h.disk.get(THEIRS)).toBe('\uFEFFtheirs\r\nmixed\n');
		expect(h.disk.get(PATH)).toContain('mine');
		expect(doc.current.dirty).toBe(false);
		expect(doc.current.other).toEqual({ path: THEIRS, whose: 'theirs' });
	});

	it('asks again when it is saved over meanwhile: all three are there', async () => {
		const doc = await inConflict();
		h.before = (p) => {
			if (p === PATH) h.disk.set(PATH, 'theirs again\n');
		};
		expect(await keepBoth(doc, 'mine', THEIRS)).toBe('changed');
		expect(h.disk.get(PATH)).toBe('theirs again\n');
		expect(h.disk.get(THEIRS)).toBe('theirs\n');
		expect(doc.current.draft).toBe('mine\n');
		await waitFor(() =>
			expect(doc.current.conflict).toEqual({ kind: 'changed', theirs: 'theirs again\n' })
		);
		expect(doc.current.other?.path).toBe(THEIRS);
	});

	it('writes nothing at all when it isn’t what was shown any more', async () => {
		const doc = await inConflict();
		h.disk.set(PATH, 'theirs again\n');
		await keepBoth(doc, 'mine', THEIRS);
		expect(h.order).toEqual([]);
		expect(doc.current.conflict).toEqual({ kind: 'changed', theirs: 'theirs again\n' });
	});

	it('says where the copy is when mine can’t be saved', async () => {
		const doc = await inConflict();
		h.before = (p) => {
			if (p === PATH) throw new Error('read-only');
		};
		await keepBoth(doc, 'mine', THEIRS);
		expect(h.disk.get(PATH)).toBe('theirs\n');
		expect(doc.current.draft).toBe('mine\n');
		expect(doc.current.conflict).not.toBeNull();
		expect(doc.current.other?.path).toBe(THEIRS);
		expect(doc.current.saveState.kind).toBe('error');
	});
});

function Editor() {
	const doc = useTextDocument({ path: PATH, paneId: 'p', keep: true });
	return (
		<>
			<button type="button" onClick={doc.startEdit}>
				edit
			</button>
			<button type="button" onClick={() => doc.setDraft('mine\n')}>
				type
			</button>
			<button type="button" onClick={() => void doc.save()}>
				save
			</button>
			<output>{doc.draft}</output>
			<FileNotices path={PATH} doc={doc} asking={doc.mode === 'edit'} />
		</>
	);
}

describe('what the person sees', () => {
	const show = () =>
		render(
			<QueryClientProvider client={new QueryClient()}>
				<Editor />
			</QueryClientProvider>
		);
	const press = async (name: string | RegExp) =>
		userEvent.click(await screen.findByRole('button', { name }));

	it('names who saved it, and the next name that is free', async () => {
		h.disk.set(PATH, 'base\n');
		h.disk.set(MINE, 'older\n');
		h.by = { who: { id: 't1', seat: 'review' }, at: Date.now() };
		show();
		await screen.findByText('base');
		await press('edit');
		await press('type');
		h.disk.set(PATH, 'theirs\n');
		await press('save');
		await screen.findByText('@review saved this file while you were editing');
		await screen.findByRole('button', { name: 'Use mine, keep @review’s as round.review.ts' });
		await press('Use @review’s, keep mine as round.mine-2.ts');
		await screen.findByText('Your version is in round.mine-2.ts');
		expect(h.disk.get('/w/round.mine-2.ts')).toBe('mine\n');
		await press('Move it to the trash');
		await waitFor(() => expect(screen.queryByText(/Your version is in/)).toBeNull());
		expect(h.disk.has('/w/round.mine-2.ts')).toBe(false);
	});

	it('warns before a copy that Git would take in, and after', async () => {
		h.disk.set(PATH, 'base\n');
		h.ignored = ['round.ts'];
		show();
		await screen.findByText('base');
		await press('edit');
		await press('type');
		h.disk.set(PATH, 'theirs\n');
		await press('save');
		await screen.findByText(/Git ignores round\.ts, but not round\.mine\.ts or round\.theirs\.ts/);
		expect(h.order).toEqual([]);
		await press(/keep mine as round\.mine\.ts/);
		await screen.findByText('Your version is in round.mine.ts');
		await screen.findByText(/Git ignores round\.ts, but not round\.mine\.ts\./);
	});

	it('says only "something else" when nobody is recorded', async () => {
		h.disk.set(PATH, 'base\n');
		show();
		await screen.findByText('base');
		await press('edit');
		await press('type');
		h.disk.set(PATH, 'theirs\n');
		await press('save');
		await screen.findByText('Something else saved this file while you were editing');
		await screen.findByRole('button', {
			name: 'Use mine, keep the one on disk as round.theirs.ts',
		});
	});

	it('offers the older of two drafts, and saves it beside the file', async () => {
		h.disk.set(PATH, 'base\n');
		const meta = { eol: '\n', bom: false };
		for (const [pane, draft, at] of [
			['p', 'older\n', 1],
			['', 'newer\n', 2],
		] as const) {
			localStorage.setItem(
				`ikenga.unsaved.draft.${pane}|${PATH}`,
				JSON.stringify({ draft, base: 'base\n', meta, path: PATH, paneId: pane || null, at })
			);
		}
		show();
		await screen.findByText('newer');
		await screen.findByText('There’s another unsaved version of this file');
		await press('Save it as round.mine.ts');
		await screen.findByText('Your version is in round.mine.ts');
		expect(h.disk.get(MINE)).toBe('older\n');
		expect(screen.queryByText(/another unsaved version/)).toBeNull();
	});
});
