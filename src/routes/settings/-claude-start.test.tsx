import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	engines: {} as Record<string, unknown>,
	fail: false,
	refuse: null as string | null,
	via: 'session',
	share: null as unknown,
	write: vi.fn(),
}));
vi.mock('@/lib/transport', async (o) => ({ ...(await o<object>()), currentShare: () => h.share }));
vi.mock('@/lib/access/client', () => ({
	accessStatus: async () => ({ share: null, caps: ['approve'], credential: { via: h.via } }),
}));
vi.mock('@/lib/settings/client', () => ({ writeSettingsField: h.write }));
vi.mock('@/lib/tauri-cmd', async (o) => ({
	...(await o<object>()),
	settingsReadFile: async () => {
		if (h.fail) throw new Error('no');
		return { effective: { engines: { ...h.engines } } };
	},
}));

import { ClaudeStartCard } from './-components/claude-start-card';

const show = () => {
	h.write.mockImplementation(async ({ field, value }) => {
		if (field === h.refuse) throw new Error('disk full');
		h.engines[field.replace('engines.', '')] = value;
	});
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<ClaudeStartCard />
		</QueryClientProvider>
	);
};
afterEach(() => {
	cleanup();
	Object.assign(h, { engines: {}, fail: false, refuse: null, via: 'session', share: null });
	h.write.mockReset();
});

const menu = async (name: RegExp) =>
	fireEvent.keyDown(await screen.findByRole('button', { name }), { key: 'Enter' });
const pick = async (name: RegExp) =>
	fireEvent.click(await screen.findByRole('menuitemradio', { name }));
const wrote = () => h.write.mock.calls.map(([w]) => [w.scope, w.field, w.value]);

it('shows what is so when nothing was set', async () => {
	show();
	expect((await screen.findByLabelText<HTMLSelectElement>('Model')).value).toBe('');
	expect(screen.getByLabelText<HTMLSelectElement>('Effort').value).toBe('');
	expect(screen.getByRole('button', { name: 'New conversations: Ask first' })).toBeTruthy();
	// As terminals have always started.
	expect(
		screen.getByRole('button', { name: 'Claude terminals: Skip all permissions' })
	).toBeTruthy();
});

it('keeps the model by its short name, and the effort, for oneself', async () => {
	show();
	const model = await screen.findByLabelText<HTMLSelectElement>('Model');
	const opus = [...model.options].find((o) => o.text.startsWith('Opus'));
	fireEvent.change(model, { target: { value: opus?.value } });
	await vi.waitFor(() => expect(wrote()).toEqual([['personal', 'engines.claudeModel', 'opus']]));
	const effort = screen.getByLabelText<HTMLSelectElement>('Effort');
	await vi.waitFor(() => expect(effort.disabled).toBe(false));
	expect(model.value).toBe(opus?.value);
	fireEvent.change(effort, { target: { value: 'high' } });
	await vi.waitFor(() =>
		expect(wrote().at(-1)).toEqual(['personal', 'engines.claudeEffort', 'high'])
	);
});

it('asks before it makes skipping everything the usual', async () => {
	show();
	await menu(/^New conversations/);
	const item = await screen.findByRole('menuitemradio', { name: /^Skip all/ });
	expect(item.closest('[data-person-only]')).not.toBeNull();
	fireEvent.click(item);
	const sure = await screen.findByRole('dialog');
	expect(sure.textContent).toContain('every conversation you start from now on');
	expect(h.write).not.toHaveBeenCalled();
	const yes = screen.getByRole('button', { name: 'Skip all permissions' });
	expect(yes.closest('[data-person-only]')).not.toBeNull();
	fireEvent.click(yes);
	await vi.waitFor(() =>
		expect(wrote()).toEqual([['personal', 'engines.claudeConversationMode', 'bypassPermissions']])
	);
});

it('a linked phone can’t make it so, and is told why', async () => {
	h.via = 'device';
	show();
	await menu(/^New conversations/);
	const item = await screen.findByRole('menuitemradio', { name: /^Skip all/ });
	await vi.waitFor(() => expect(item.getAttribute('aria-disabled')).toBe('true'));
	expect(item.textContent).toContain('Only on the computer that runs Ikenga');
	fireEvent.click(item);
	expect(screen.queryByRole('dialog')).toBeNull();
});

it('a terminal’s mode is saved before it asks, and says when it wasn’t', async () => {
	h.refuse = 'engines.claudeTerminalsAsk';
	show();
	await menu(/^Claude terminals/);
	await pick(/^Plan only/);
	expect((await screen.findByRole('alert')).textContent).toContain('disk full');
	expect(wrote()).toEqual([
		['personal', 'engines.claudeTerminalMode', 'plan'],
		['personal', 'engines.claudeTerminalsAsk', true],
	]);
	expect(
		screen.getByRole('button', { name: 'Claude terminals: Skip all permissions' })
	).toBeTruthy();
});

it('that couldn’t be read says what happens then', async () => {
	h.fail = true;
	show();
	expect((await screen.findByRole('alert')).textContent).toContain('Claude asks first');
});

it('is not there for someone the project is shared with', () => {
	h.share = { scope: 'project' };
	expect(show().container.innerHTML).toBe('');
});
