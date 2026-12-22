// Gap audit rank 16 — "Attach Chrome profile / tab…" opens a picker that
// talks to managed Chrome through `iyke_endpoint`, which the headless daemon
// does not serve. The palette leaves the entry out in a remote browser
// session and keeps it on the desktop.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ remote: false }));

vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	isRemoteWebSession: () => h.remote,
	listen: () => Promise.resolve(() => {}),
}));
vi.mock('@/lib/transport', async (orig) => ({
	...(await orig<typeof import('@/lib/transport')>()),
	listen: () => Promise.resolve(() => {}),
	fetchStatuslineSnapshots: () => Promise.resolve({}),
}));
vi.mock('./chrome-picker/chrome-picker-dialog', () => ({ ChromePickerDialog: () => null }));
vi.mock('@/terminal/single-terminal', () => ({
	createClaudeTerminalSession: vi.fn(),
	createTerminalSession: vi.fn(),
}));

import { CommandPalette } from './command-palette';

// jsdom has no ResizeObserver / scrollIntoView; cmdk reaches for both.
globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
} as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

afterEach(() => {
	cleanup();
	h.remote = false;
});

async function openActions() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<CommandPalette open mode="all" onOpenChange={() => {}} />
		</QueryClientProvider>
	);
	await userEvent.setup().type(screen.getByRole('combobox'), '>');
}

describe('Attach Chrome palette entry (gap rank 16)', () => {
	it('is absent in a remote browser session', async () => {
		h.remote = true;
		await openActions();
		expect(screen.queryByText('Attach a Chrome profile or tab…')).toBeNull();
		// The other actions are still there.
		expect(screen.getByText('Pin this page to the activity bar…')).toBeTruthy();
	});

	it('is offered on the desktop', async () => {
		await openActions();
		expect(screen.getByText('Attach a Chrome profile or tab…')).toBeTruthy();
	});
});
