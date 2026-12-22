import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
	list: vi.fn(),
	read: vi.fn(),
	write: vi.fn(),
	remove: vi.fn(),
	confirm: vi.fn(),
}));
vi.mock('@/lib/iyke/memory', async (orig) => ({
	...(await orig<typeof import('@/lib/iyke/memory')>()),
	listScratchpads: m.list,
	readScratchpad: m.read,
	writeScratchpad: m.write,
	deleteScratchpad: m.remove,
	listenScratchpadChanges: () => Promise.resolve(() => {}),
}));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	isRemoteWebSession: () => false,
}));
vi.mock('@/lib/transport/dialog-shim', () => ({ confirm: m.confirm }));

import { ChangedError } from '@/lib/iyke/memory';
import { resetPadsForTests } from '@/lib/work-lists/scratchpads';
import { ScratchpadsPage } from './scratchpads-page';

const pad = (name: string, preview = 'first line') => ({
	id: name,
	name,
	updated_at: 5,
	updated_by: '@scout',
	preview,
});
const user = userEvent.setup();
function mount() {
	render(
		<QueryClientProvider
			client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
		>
			<ScratchpadsPage />
		</QueryClientProvider>
	);
}
const text = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'notes' });

beforeEach(() => {
	localStorage.clear();
	for (const f of Object.values(m)) f.mockReset();
	m.list.mockResolvedValue({ scratchpads: [pad('notes'), pad('other', '# Splits')] });
	m.read.mockResolvedValue({ body: 'hello', updated_at: 5, updated_by: '@scout' });
	m.write.mockResolvedValue({ updated_at: 6 });
	m.remove.mockResolvedValue({ ok: true });
});
afterEach(() => {
	cleanup();
	resetPadsForTests();
});

it('a failed list is not an empty one', async () => {
	m.list.mockRejectedValue(new Error('bridge down'));
	mount();
	expect(await screen.findByText('Couldn’t read your scratchpads')).toBeTruthy();
	expect(screen.queryByText('No scratchpads yet')).toBeNull();
});

it('finds, opens, and a search with no match can be cleared', async () => {
	mount();
	const find = await screen.findByRole('searchbox', { name: 'Find in scratchpads' });
	await user.type(find, 'splits');
	expect(screen.queryByText('notes')).toBeNull();
	expect(screen.getByText('Splits')).toBeTruthy();
	await user.type(find, 'zzz');
	await user.click(screen.getByRole('button', { name: 'Clear search' }));
	await user.click(screen.getByText('notes'));
	await waitFor(() => expect(text().value).toBe('hello'));
	expect(document.activeElement).toBe(text());
});

it('a name that is taken says so and empties nothing', async () => {
	m.write.mockRejectedValue(new ChangedError('exists', { body: 'x' }));
	mount();
	await user.click(await screen.findByRole('button', { name: 'New scratchpad' }));
	const name = screen.getByRole('textbox', { name: 'Name of the new scratchpad' });
	await user.type(name, 'label call{Enter}');
	expect(
		await screen.findByText('There is already a scratchpad called “label-call”.')
	).toBeTruthy();
	expect(m.write).toHaveBeenCalledWith('label-call', '', expect.any(String), 0);
});

it('both texts are on screen while the person chooses, and Keep both stores both', async () => {
	mount();
	await user.click(await screen.findByText('notes'));
	await waitFor(() => expect(text().value).toBe('hello'));
	m.write.mockRejectedValueOnce(
		new ChangedError('changed', {
			body: 'hello\nchecked 3 more\nsame in each',
			updated_at: 9,
			updated_by: '@scout',
		})
	);
	await user.type(text(), ', mine');
	await user.tab();
	expect(await screen.findByText('@scout added 2 lines while you were typing')).toBeTruthy();
	expect(screen.getByText(/checked 3 more/)).toBeTruthy();
	expect(text().value).toBe('hello, mine');
	expect(screen.getByRole('button', { name: 'Keep @scout’s' })).toBeTruthy();
	await user.click(screen.getByRole('button', { name: 'Keep both' }));
	await waitFor(() =>
		expect(m.write).toHaveBeenLastCalledWith(
			'notes',
			'hello, mine\nchecked 3 more\nsame in each',
			expect.any(String),
			9
		)
	);
	expect(await screen.findByText('Saved')).toBeTruthy();
});

it('deleting asks first, and names the version that was seen', async () => {
	m.confirm.mockResolvedValue(false);
	mount();
	await user.click(await screen.findByText('notes'));
	const del = await screen.findByRole('button', { name: 'Delete notes' });
	await user.click(del);
	expect(m.remove).not.toHaveBeenCalled();
	m.confirm.mockResolvedValue(true);
	await user.click(del);
	await waitFor(() => expect(m.remove).toHaveBeenCalledWith('notes', expect.any(String), 5));
});
