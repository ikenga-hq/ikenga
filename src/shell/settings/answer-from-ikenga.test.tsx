import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
	get: vi.fn<(key: string) => Promise<string | null>>(),
	set: vi.fn<(key: string, value: string) => Promise<void>>(),
}));
vi.mock('@/lib/tauri-cmd', () => ({ settingsGet: m.get, settingsSet: m.set }));

import { AnswerFromIkenga } from './answer-from-ikenga';

const KEY = 'permissions.answer_from_ikenga';
const show = () =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<AnswerFromIkenga />
		</QueryClientProvider>
	);

beforeEach(() => {
	m.get.mockReset().mockResolvedValue(null);
	m.set.mockReset().mockResolvedValue(undefined);
});
afterEach(cleanup);

it('is off until turned on, for every terminal at once', async () => {
	show();
	const toggle = await screen.findByRole('switch', { name: 'Answer from Ikenga' });
	expect(toggle.getAttribute('aria-checked')).toBe('false');
	m.get.mockResolvedValue('true');
	fireEvent.click(toggle);
	await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
	expect(m.set).toHaveBeenCalledWith(KEY, 'true');
});

it('a setting that can’t be read is not shown as off', async () => {
	m.get.mockRejectedValue(new Error('database is locked'));
	show();
	expect((await screen.findByRole('alert')).textContent).toContain('database is locked');
	expect(screen.queryByRole('switch')).toBeNull();
	m.get.mockResolvedValue('true');
	fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
	const toggle = await screen.findByRole('switch');
	expect(toggle.getAttribute('aria-checked')).toBe('true');
});

it('a change that didn’t save goes back, and says so', async () => {
	m.set.mockRejectedValue(new Error('read-only'));
	show();
	const toggle = await screen.findByRole('switch');
	fireEvent.click(toggle);
	expect((await screen.findByRole('alert')).textContent).toContain('read-only');
	expect(toggle.getAttribute('aria-checked')).toBe('false');
});
