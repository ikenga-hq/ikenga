// Someone who was given a file to read is told so, where others would find Edit.

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const h = vi.hoisted(() => ({ share: null as null | { role: string; scope: string } }));
vi.mock('@/lib/transport', async (o) => ({
	...(await o<object>()),
	currentShare: () => h.share,
	isReadOnlyShare: () => h.share !== null && h.share.role !== 'operator',
}));
vi.mock('@/lib/tauri-cmd', async (o) => ({
	...(await o<object>()),
	fsRead: async () => ({ bytes: [104, 105], mime: 'text/csv', print: 'x' }),
	fsStat: async () => ({ size: 2, isDir: false, modifiedMs: 0, mime: '' }),
	fsWatch: async () => 'w',
	fsListenWatch: async () => () => {},
	fsUnwatch: async () => {},
}));
vi.mock('./lib/recents', () => ({ recordViewerOpen: async () => {} }));

import { ViewerRouter } from './auto-router';

afterEach(cleanup);
const show = (path: string, share: typeof h.share, editable = true) => {
	h.share = share;
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ViewerRouter path={path} chromeless editable={editable} />
		</QueryClientProvider>
	);
};
const SAID = 'View only. This is shared with you to read.';

it.each(['project', 'artifact'])('says so in a shared %s', async (scope) => {
	show('/w/a.csv', { role: 'guest', scope });
	expect(await screen.findByText(SAID)).toBeTruthy();
	expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
});

it('but not to who may edit, nor of what nobody edits here', async () => {
	show('/w/a.csv', { role: 'operator', scope: 'project' });
	expect(await screen.findByRole('button', { name: 'Edit' })).toBeTruthy();
	expect(screen.queryByText(SAID)).toBeNull();
	cleanup();
	show('/w/a.zip', { role: 'guest', scope: 'project' });
	expect(await screen.findByText(/can’t show/)).toBeTruthy();
	expect(screen.queryByText(SAID)).toBeNull();
	cleanup();
	// A thumbnail.
	show('/w/a.csv', { role: 'guest', scope: 'project' }, false);
	expect(await screen.findByText('hi')).toBeTruthy();
	expect(screen.queryByText(SAID)).toBeNull();
});
