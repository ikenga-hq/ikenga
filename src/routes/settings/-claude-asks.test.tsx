import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ asks: false, fail: false, share: null as unknown, write: vi.fn() }));
vi.mock('@/lib/transport', async (o) => ({ ...(await o<object>()), currentShare: () => h.share }));
vi.mock('@/lib/settings/client', () => ({ writeSettingsField: h.write }));
vi.mock('@/lib/tauri-cmd', async (o) => ({
	...(await o<object>()),
	settingsReadFile: async () => {
		if (h.fail) throw new Error('no');
		return { effective: { engines: { claudeTerminalsAsk: h.asks } } };
	},
}));

import { ClaudeAsksRow } from './-components/claude-asks-row';

const show = () =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ClaudeAsksRow />
		</QueryClientProvider>
	);
afterEach(() => {
	cleanup();
	Object.assign(h, { asks: false, fail: false, share: null });
	h.write.mockReset();
});

it('says what is set and what it means, and keeps what is picked, for oneself', async () => {
	h.write.mockImplementation(async ({ value }) => {
		h.asks = value;
	});
	show();
	await screen.findByText(/runs commands and changes files without asking you/);
	expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Works without asking' }).checked).toBe(true);
	const asks = screen.getByRole<HTMLInputElement>('radio', { name: 'Asks first' });
	// An agent can't press it.
	expect(asks.closest('[data-person-only]')).not.toBeNull();
	await userEvent.click(asks);
	expect(h.write).toHaveBeenCalledWith({
		scope: 'personal',
		field: 'engines.claudeTerminalsAsk',
		value: true,
	});
	await screen.findByText(/Claude asks as your own Claude settings say/);
	expect(screen.getByText(/Running ones stay as they are/)).toBeTruthy();
	expect(asks.checked).toBe(true);
});

it('that couldn’t be read says what happens then', async () => {
	h.fail = true;
	show();
	expect((await screen.findByRole('alert')).textContent).toContain('they ask first');
	expect(screen.queryByRole('radio')).toBeNull();
});

it('is not there for someone the project is shared with', () => {
	h.share = { scope: 'project' };
	const { container } = show();
	expect(container.innerHTML).toBe('');
});
