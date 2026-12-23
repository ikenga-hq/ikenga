// A save against a host that compares and writes in one step: what another
// program writes at the worst moment is never written over.

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionKey, useEditingStore } from '@/lib/editing/editing-store';

const PATH = '/w/n.md';
const h = vi.hoisted(() => ({
	disk: new Map<string, string>(),
	/** Runs once after the next read, before its reader can write. */
	next: null as null | (() => void),
}));
vi.mock('@/lib/tauri-cmd', () => ({
	fsRead: vi.fn(async (path: string) => {
		const text = h.disk.get(path);
		const next = h.next;
		h.next = null;
		if (text === undefined) {
			next?.();
			throw new Error('not found');
		}
		const read = { bytes: [...new TextEncoder().encode(text)], mime: '', print: `p:${text}` };
		next?.();
		return read;
	}),
	fsWriteText: vi.fn(async (path: string, text: string, expect?: string) => {
		const now = h.disk.get(path);
		if (expect === '-' ? now !== undefined : expect !== `p:${now}`) {
			return { outcome: now === undefined ? 'missing' : 'changed' };
		}
		h.disk.set(path, text);
		return { outcome: 'saved' };
	}),
	fsWatch: vi.fn(async () => 'w1'),
	fsListenWatch: vi.fn(async () => () => {}),
	fsUnwatch: vi.fn(async () => {}),
}));

import { CHANGED_ON_DISK, KEEPS_CHANGING, saveSession } from './save-session';
import { useTextDocument } from './use-text-document';

beforeEach(() => {
	h.disk.clear();
	h.next = null;
	useEditingStore.setState({ sessions: {} });
});
afterEach(cleanup);

async function edited(from: string, to: string) {
	h.disk.set(PATH, from);
	const { result } = renderHook(() => useTextDocument({ path: PATH, paneId: 'p' }));
	await waitFor(() => expect(result.current.load.kind).toBe('ready'));
	act(() => result.current.startEdit());
	act(() => result.current.setDraft(to));
	return result;
}

describe('a write between the look and the save', () => {
	it('is there afterwards, and the person is asked', async () => {
		const doc = await edited('base\n', 'mine\n');
		h.next = () => h.disk.set(PATH, 'theirs\n');
		await act(() => doc.current.save());
		expect(h.disk.get(PATH)).toBe('theirs\n');
		expect(doc.current.conflict).toEqual({ kind: 'changed', theirs: 'theirs\n' });
		expect(doc.current.draft).toBe('mine\n');
		// Mine, over that one and no other.
		h.next = () => h.disk.set(PATH, 'theirs again\n');
		await act(() => doc.current.keepMine());
		expect(h.disk.get(PATH)).toBe('theirs again\n');
		expect(doc.current.conflict).toEqual({ kind: 'changed', theirs: 'theirs again\n' });
		await act(() => doc.current.keepMine());
		expect(h.disk.get(PATH)).toBe('mine\n');
		expect(doc.current.dirty).toBe(false);
	});

	it('that only changed the line endings isn’t a conflict: they are kept', async () => {
		const doc = await edited('base\n', 'mine\n');
		h.next = () => h.disk.set(PATH, 'base\r\n');
		await act(() => doc.current.save());
		expect(h.disk.get(PATH)).toBe('mine\r\n');
		expect(doc.current.conflict).toBeNull();
	});

	it('"Save anyway" doesn’t replace a file that is back', async () => {
		const doc = await edited('base\n', 'mine\n');
		h.disk.delete(PATH);
		await act(() => doc.current.save());
		expect(doc.current.conflict).toEqual({ kind: 'deleted' });
		h.next = () => h.disk.set(PATH, 'back\n');
		await act(() => doc.current.keepMine());
		expect(h.disk.get(PATH)).toBe('back\n');
		expect(doc.current.conflict).toEqual({ kind: 'changed', theirs: 'back\n' });
	});

	it('over and over: gives up, and says that nothing was written', async () => {
		const doc = await edited('base\n', 'mine\n');
		let crlf = false;
		const again = () => {
			crlf = !crlf;
			h.disk.set(PATH, crlf ? 'base\r\n' : 'base\n');
			h.next = again;
		};
		h.next = again;
		await act(() => doc.current.save());
		expect(doc.current.saveState).toEqual({ kind: 'error', message: KEEPS_CHANGING });
		expect(doc.current.draft).toBe('mine\n');
	});

	it('is seen as well by a save from outside the editor', async () => {
		const key = sessionKey(PATH, 'gone');
		h.disk.set(PATH, 'base\n');
		useEditingStore.getState().upsert(key, {
			path: PATH,
			paneId: 'gone',
			mounted: false,
			dirty: true,
			stash: { draft: 'mine\n', base: 'base\n', meta: { eol: '\n', bom: false } },
		});
		h.next = () => h.disk.set(PATH, 'theirs\n');
		expect(await saveSession(key)).toBe(CHANGED_ON_DISK);
		expect(h.disk.get(PATH)).toBe('theirs\n');
		expect(useEditingStore.getState().sessions[key]?.stash?.draft).toBe('mine\n');
	});
});
