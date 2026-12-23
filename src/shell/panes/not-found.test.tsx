// A missing file is only called missing when nobody's text is behind it.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ stat: vi.fn() }));
vi.mock('@/lib/tauri-cmd', async (o) => ({ ...(await o<object>()), fsStat: h.stat }));

import { sessionKey, useEditingStore } from '@/lib/editing/editing-store';
import { useFileMissing, useMissingFiles } from './not-found';

const PATH = '/w/gone.md';
const GONE = new Error('stat failed: No such file or directory (os error 2)');
const draft = { draft: 'mine', base: 'base', meta: { eol: '\n' as const, bom: false } };

beforeEach(() => {
	localStorage.clear();
	useEditingStore.setState({ sessions: {} });
	useMissingFiles.setState({ paths: {} });
	h.stat.mockReset().mockRejectedValue(GONE);
});
afterEach(cleanup);

const look = () => {
	const client = new QueryClient();
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
	return renderHook(() => useFileMissing(PATH), { wrapper }).result;
};
/** The answer is in, and nothing came of it. */
const settled = async () => {
	await waitFor(() => expect(h.stat).toHaveBeenCalled());
	await new Promise((r) => setTimeout(r, 20));
};

it('a file that isn’t there, and that nobody was writing in', async () => {
	const missing = look();
	await waitFor(() => expect(missing.current).toBe(true));
	expect(useMissingFiles.getState().paths).toEqual({ [PATH]: true });
});

it.each(['', 'p7'])('not one with a draft kept from pane "%s" or an earlier run', async (pane) => {
	localStorage.setItem(
		`ikenga.unsaved.draft.${pane}|${PATH}`,
		JSON.stringify({ ...draft, path: PATH, paneId: pane || null, at: 1 })
	);
	const missing = look();
	await settled();
	expect(missing.current).toBe(false);
	expect(useMissingFiles.getState().paths).toEqual({});
});

it('nor one with unsaved changes in this run', async () => {
	useEditingStore.getState().upsert(sessionKey(PATH, 'p1'), {
		path: PATH,
		paneId: 'p1',
		mounted: false,
		dirty: true,
		stash: draft,
	});
	const missing = look();
	await new Promise((r) => setTimeout(r, 20));
	expect(missing.current).toBe(false);
});

it('nor one that can’t be looked at', async () => {
	h.stat.mockRejectedValue(new Error('path outside allowlist: /w'));
	const missing = look();
	await settled();
	expect(missing.current).toBe(false);
});
