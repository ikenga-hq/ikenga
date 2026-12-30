// Settings › AI accounts: sharing one key, what is never shared or shown, who
// sees what, and what new work starts with.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AiAccounts, AiProvider, AiProviderAccount, SharedKey } from '@/lib/tauri-cmd';

const cmd = vi.hoisted(() => ({
	aiAccounts: vi.fn(),
	aiKeyTest: vi.fn(),
	aiKeyShare: vi.fn(),
	aiKeyChange: vi.fn(),
	aiKeyStop: vi.fn(),
	aiAccountDefault: vi.fn(),
	spendingOverview: vi.fn(),
	spendingSetLimit: vi.fn(),
	detectAgents: vi.fn(),
}));
const listeners = vi.hoisted(() => new Map<string, () => void>());
const terminal = vi.hoisted(() => ({ create: vi.fn(() => 't1'), other: vi.fn(() => 't2') }));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	...cmd,
	listen: async (event: string, handler: () => void) => {
		listeners.set(event, handler);
		return () => listeners.delete(event);
	},
}));
vi.mock('@tanstack/react-router', async () => (await import('../people/test-router')).linkOnly);
vi.mock('@/terminal/single-terminal', () => ({
	createClaudeTerminalSession: terminal.create,
	createTerminalSession: terminal.other,
}));

import { installPersonOnly } from '@/lib/person-only';
import { queryClient } from '@/lib/query-client';

import { AiAccountsPage } from './page';

// Made up.
const KEY = 'sk-ant-api03-made-up-for-a-test-0000000000-4Q7A';
const TOKEN = 'sk-ant-oat01-made-up-for-a-test-0000000000';

const none: AiProviderAccount = { shared: null, me: { default: 'own', may_use_shared: false } };
const NONE: AiAccounts = {
	available: true,
	can_manage: true,
	providers: { anthropic: none, openai: none, openrouter: none },
	people: [
		{ id: 'ada', name: 'Ada' },
		{ id: 'tobi', name: 'Tobi' },
	],
	agents: [{ id: 'tobi/scout', name: '@scout', person_id: 'tobi' }],
};
const has = (over: Partial<SharedKey> = {}): AiProviderAccount => ({
	me: { default: 'shared', may_use_shared: true },
	shared: {
		name: 'Claude, Kola Studio',
		last4: '4Q7A',
		added_at: Date.now(),
		tested_at: Date.now(),
		use: { kind: 'everyone' },
		state: 'working',
		state_at: Date.now(),
		...over,
	},
});
const only = (keys: Partial<Record<AiProvider, AiProviderAccount>>): AiAccounts => ({
	...NONE,
	providers: { ...NONE.providers, ...keys },
});
const shared = (over: Partial<SharedKey> = {}) => only({ anthropic: has(over) });
const limits = (person_usd: number | null, agent_usd: number | null) => ({
	month: '2026-12',
	me: 'ada',
	people: [],
	agents: [],
	requests: [],
	defaults: { person_usd, agent_usd },
});

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const keyBox = () => screen.getByLabelText<HTMLInputElement>(/^Key from /);
const paste = (text: string) =>
	act(async () => {
		fireEvent.paste(keyBox(), { clipboardData: { getData: () => text } });
	});
const show = async () => {
	render(<AiAccountsPage />);
	await waitFor(() => expect(document.querySelector('[data-ai-accounts="ready"]')).toBeTruthy());
};
const openShare = async (what = 'Share a Claude key') => {
	await show();
	await userEvent.click(button(what));
	await screen.findByLabelText('Each person');
};
/** Everywhere the key could have been left behind. */
const leftBehind = () =>
	[
		document.documentElement.outerHTML,
		...[...document.querySelectorAll('input')].map((i) => i.value),
		JSON.stringify({ ...localStorage }),
		JSON.stringify({ ...sessionStorage }),
		window.location.href,
		JSON.stringify(
			queryClient
				.getQueryCache()
				.getAll()
				.map((q) => [q.queryKey, q.state])
		),
		JSON.stringify(
			queryClient
				.getMutationCache()
				.getAll()
				.map((m) => m.state)
		),
	].join('\n');

let logged: string[];
beforeEach(() => {
	queryClient.clear();
	listeners.clear();
	for (const f of Object.values(cmd)) f.mockReset();
	terminal.create.mockClear();
	terminal.other.mockClear();
	cmd.aiAccounts.mockResolvedValue(NONE);
	cmd.aiKeyTest.mockResolvedValue({ ok: true, last4: '4Q7A' });
	cmd.aiKeyShare.mockResolvedValue(shared());
	cmd.spendingOverview.mockResolvedValue(limits(80, 25));
	cmd.spendingSetLimit.mockResolvedValue(undefined);
	cmd.detectAgents.mockResolvedValue([{ id: 'claude-code', display: 'Claude', authed: true }]);
	logged = [];
	for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
		vi.spyOn(console, level).mockImplementation(
			(...a) => void logged.push(a.map(String).join(' '))
		);
	}
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe('sharing a key', () => {
	it('tests it on paste, saves changed limits, shares it, and keeps none of it', async () => {
		await openShare();
		await userEvent.clear(screen.getByLabelText('Name'));
		await userEvent.type(screen.getByLabelText('Name'), 'Claude, Kola Studio');
		expect(keyBox().type).toBe('password');
		await paste(`${KEY}\n`);
		expect(cmd.aiKeyTest).toHaveBeenCalledWith('anthropic', KEY);
		expect(screen.getByText('Tested just now, and it works')).toBeTruthy();
		// Already out of the page, while the form is still open.
		expect(leftBehind()).not.toContain(KEY);
		expect(screen.getByLabelText<HTMLInputElement>('Each person').value).toBe('80');
		await userEvent.clear(screen.getByLabelText('Each agent'));
		await userEvent.type(screen.getByLabelText('Each agent'), '20');
		await userEvent.click(button('Share with everyone'));
		expect(cmd.spendingSetLimit.mock.calls).toEqual([['agent', null, { kind: 'amount', usd: 20 }]]);
		expect(cmd.aiKeyShare).toHaveBeenCalledWith('anthropic', {
			name: 'Claude, Kola Studio',
			key: KEY,
			use: { kind: 'everyone' },
		});
		expect(await screen.findByText('Who can use it')).toBeTruthy();
		expect(screen.getByText('4Q7A')).toBeTruthy();
		expect(leftBehind()).not.toContain('sk-ant');
		expect(logged.join('\n')).not.toContain('sk-ant');
	});

	it('sets the limits before the key, and shares nothing when that fails', async () => {
		cmd.spendingOverview.mockResolvedValue(limits(null, null));
		cmd.spendingSetLimit.mockRejectedValue(new Error('forbidden: only the owner can do this'));
		await openShare();
		await paste(KEY);
		await userEvent.click(button('Share with everyone'));
		expect(
			screen.getByText('Set at least one limit before you share it with everyone.')
		).toBeTruthy();
		expect(cmd.aiKeyShare).not.toHaveBeenCalled();
		await userEvent.type(screen.getByLabelText('Each person'), '50');
		await userEvent.click(button('Share with everyone'));
		expect(
			await screen.findByText(/The limits weren’t saved, so the key wasn’t shared/)
		).toBeTruthy();
		expect(cmd.aiKeyShare).not.toHaveBeenCalled();
	});

	it('refuses a subscription token before anything is sent, and says what to do', async () => {
		await openShare();
		await paste(TOKEN);
		expect(cmd.aiKeyTest).not.toHaveBeenCalled();
		const note = within(screen.getByRole('alert'));
		expect(note.getByText('This one can’t be shared')).toBeTruthy();
		expect(note.getByText(/It wasn’t sent or saved/)).toBeTruthy();
		expect(leftBehind()).not.toContain('sk-ant');
		await userEvent.click(note.getByRole('button', { name: 'Sign in with Claude' }));
		expect(terminal.create).toHaveBeenCalledWith({ account: 'own' }, expect.any(String));
		await userEvent.click(button('Share with everyone'));
		expect(cmd.aiKeyShare).not.toHaveBeenCalled();
		expect(screen.getByText('Paste a key that works first.')).toBeTruthy();
	});

	it('says why another key was refused, and keeps none of it', async () => {
		await openShare();
		await paste('sk-ant-admin01-made-up-000000000000');
		expect(screen.getByRole('alert').textContent).toMatch(/admin key/);
		expect(cmd.aiKeyTest).not.toHaveBeenCalled();
		cmd.aiKeyTest.mockResolvedValue({ ok: false, reason: 'refused', message: 'no' });
		await paste(KEY);
		expect(screen.getByRole('alert').textContent).toMatch(/Anthropic turned this key down/);
		expect(leftBehind()).not.toContain(KEY);
	});

	it('takes a key that a phone’s keyboard put in, and one that was typed', async () => {
		await openShare();
		await act(async () => void fireEvent.change(keyBox(), { target: { value: KEY } }));
		expect(cmd.aiKeyTest).toHaveBeenCalledWith('anthropic', KEY);
		await userEvent.click(button('Use another key'));
		await userEvent.type(keyBox(), 'my password{Enter}');
		expect(screen.getByRole('alert').textContent).toMatch(/doesn’t look like a key/);
		expect(keyBox().value).toBe('');
	});

	it('tries again without a second paste when Anthropic couldn’t be reached', async () => {
		cmd.aiKeyTest.mockResolvedValueOnce({ ok: false, reason: 'unreachable', message: 'x' });
		await openShare();
		await paste(KEY);
		expect(screen.getByText(/Couldn’t reach Anthropic/)).toBeTruthy();
		await userEvent.click(button('Try again'));
		expect(cmd.aiKeyTest).toHaveBeenCalledTimes(2);
		expect(screen.getByText('Tested just now, and it works')).toBeTruthy();
	});

	it('drops the answer of a test that was cancelled', async () => {
		let answer: (v: unknown) => void = () => {};
		cmd.aiKeyTest.mockReturnValue(new Promise((r) => (answer = r)));
		await openShare();
		await paste(KEY);
		await userEvent.click(button('Cancel the test'));
		await act(async () => answer({ ok: true, last4: '4Q7A' }));
		expect(screen.queryByText('Tested just now, and it works')).toBeNull();
		await userEvent.click(button('Share with everyone'));
		expect(cmd.aiKeyShare).not.toHaveBeenCalled();
	});

	it('can be for chosen people and agents, without a limit', async () => {
		cmd.spendingOverview.mockResolvedValue(limits(null, null));
		await openShare();
		await paste(KEY);
		await userEvent.click(screen.getByRole('radio', { name: /Only the people/ }));
		await userEvent.click(button('Share with those I chose'));
		expect(screen.getByText('Choose at least one person or agent.')).toBeTruthy();
		await userEvent.click(screen.getByRole('checkbox', { name: 'Ada' }));
		await userEvent.click(screen.getByRole('checkbox', { name: '@scout, Tobi’s agent' }));
		await userEvent.click(button('Share with those I chose'));
		expect(cmd.aiKeyShare.mock.calls[0][1].use).toEqual({
			kind: 'chosen',
			people: ['ada'],
			agents: ['tobi/scout'],
		});
	});

	it('does nothing for a click that no person made', async () => {
		const off = installPersonOnly();
		try {
			await openShare();
			await paste(KEY);
			button('Share with everyone').click();
			expect(cmd.aiKeyShare).not.toHaveBeenCalled();
		} finally {
			off();
		}
	});
});

describe('a key that is shared', () => {
	it('is renamed, given to others, and stopped by the owner', async () => {
		cmd.aiAccounts.mockResolvedValue(shared());
		cmd.aiKeyChange.mockResolvedValue(shared({ name: 'Team key' }));
		cmd.aiKeyStop.mockResolvedValue(NONE);
		await show();
		await userEvent.click(button('Rename'));
		await userEvent.clear(screen.getByLabelText('Name'));
		await userEvent.type(screen.getByLabelText('Name'), 'Team key{Enter}');
		expect(cmd.aiKeyChange).toHaveBeenLastCalledWith('anthropic', { name: 'Team key' });
		expect(await screen.findByText('Team key')).toBeTruthy();

		await userEvent.click(button('Change who can use it'));
		await userEvent.click(screen.getByRole('radio', { name: /Only the people/ }));
		await userEvent.click(screen.getByRole('checkbox', { name: 'Tobi' }));
		await userEvent.click(button('Save'));
		expect(cmd.aiKeyChange).toHaveBeenLastCalledWith('anthropic', {
			use: { kind: 'chosen', people: ['tobi'], agents: [] },
		});

		await userEvent.click(button('Stop sharing'));
		const ask = within(screen.getByRole('dialog'));
		expect(ask.getByText(/stop at once, also in the middle of an answer/)).toBeTruthy();
		expect(document.activeElement?.textContent).toBe('Keep sharing');
		await userEvent.click(ask.getByRole('button', { name: 'Stop sharing' }));
		expect(await screen.findByRole('button', { name: 'Share a Claude key' })).toBeTruthy();
	});

	it('is replaced under the same name and for the same people', async () => {
		const use = { kind: 'chosen' as const, people: ['ada'], agents: [] };
		cmd.aiAccounts.mockResolvedValue(shared({ use, state: 'refused' }));
		await show();
		expect(screen.getByText(/Anthropic turned this key down, so nothing can run/)).toBeTruthy();
		await userEvent.click(button('Replace the key'));
		expect(button('Replace the key').hasAttribute('disabled')).toBe(true);
		expect(screen.getByText(/that run on the old key stop/)).toBeTruthy();
		await paste(KEY);
		await userEvent.click(button('Replace the key'));
		expect(cmd.aiKeyShare).toHaveBeenCalledWith('anthropic', {
			name: 'Claude, Kola Studio',
			key: KEY,
			use,
		});
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(leftBehind()).not.toContain('sk-ant');
	});

	it('asks for a limit when everyone is let in and there is none', async () => {
		cmd.spendingOverview.mockResolvedValue(limits(null, null));
		cmd.aiAccounts.mockResolvedValue(
			shared({ use: { kind: 'chosen', people: ['ada'], agents: [] } })
		);
		cmd.aiKeyChange.mockResolvedValue(shared());
		await show();
		await userEvent.click(button('Change who can use it'));
		await userEvent.click(screen.getByRole('radio', { name: 'Everyone' }));
		await userEvent.click(button('Save'));
		expect(cmd.aiKeyChange).not.toHaveBeenCalled();
		await userEvent.type(screen.getByLabelText('Each person'), '50');
		await userEvent.click(button('Save'));
		expect(cmd.spendingSetLimit).toHaveBeenCalledWith('person', null, { kind: 'amount', usd: 50 });
		expect(cmd.aiKeyChange).toHaveBeenCalledWith('anthropic', { use: { kind: 'everyone' } });
	});

	it('keeps a refusal in view', async () => {
		cmd.aiAccounts.mockResolvedValue(shared());
		cmd.aiKeyStop.mockRejectedValue(new Error('forbidden: only the owner can do this'));
		await show();
		await userEvent.click(button('Stop sharing'));
		await userEvent.click(
			within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' })
		);
		expect(screen.getByRole('alert').textContent).toBe(
			'It’s still shared. Only the owner can do this.'
		);
	});
});

describe('a key for Codex or OpenCode', () => {
	// Made up too.
	const OPENAI = 'sk-proj-made-up-for-a-test-00000000000000000000-7TXD';
	const OPENROUTER = 'sk-or-v1-made-up-for-a-test-000000000000-9KLM';
	const program = (id: string, authed: boolean) => ({
		id,
		executable_path: `/usr/bin/${id}`,
		authed,
	});

	it('is shared for its own service, with what to set there first', async () => {
		cmd.aiKeyTest.mockResolvedValue({ ok: true, last4: '7TXD' });
		cmd.aiKeyShare.mockResolvedValue(
			only({ openai: has({ name: 'OpenAI, shared key', last4: '7TXD' }) })
		);
		await openShare('Share an OpenAI key');
		expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('OpenAI, shared key');
		expect(screen.getByText(/An alert alone stops nothing/)).toBeTruthy();
		await paste(KEY);
		expect(screen.getByRole('alert').textContent).toMatch(/doesn’t look like a key from OpenAI/);
		expect(cmd.aiKeyTest).not.toHaveBeenCalled();
		await paste(OPENAI);
		expect(cmd.aiKeyTest).toHaveBeenCalledWith('openai', OPENAI);
		await userEvent.click(button('Share with everyone'));
		expect(cmd.aiKeyShare).toHaveBeenCalledWith('openai', {
			name: 'OpenAI, shared key',
			key: OPENAI,
			use: { kind: 'everyone' },
		});
		const one = within(await screen.findByRole('region', { name: 'OpenAI, shared key' }));
		expect(one.getByText(/From OpenAI, for Codex/)).toBeTruthy();
		expect(button('Share a Claude key')).toBeTruthy();
		await waitFor(() =>
			expect(document.activeElement?.closest('[data-service]')?.getAttribute('data-service')).toBe(
				'openai'
			)
		);
		expect(leftBehind()).not.toContain('made-up-for-a-test');
		expect(logged.join('\n')).not.toContain('made-up-for-a-test');
	});

	it('is never what somebody’s own ChatGPT sign-in left', async () => {
		cmd.detectAgents.mockResolvedValue([program('codex', false)]);
		await openShare('Share an OpenAI key');
		await paste('{"tokens":{"access_token":"eyJmYWtlIjoidG9rZW4ifQ.made-up-for-a-test"}}');
		const note = within(screen.getByRole('alert'));
		expect(note.getByText(/own Codex sign-in/)).toBeTruthy();
		expect(cmd.aiKeyTest).not.toHaveBeenCalled();
		expect(leftBehind()).not.toContain('made-up-for-a-test');
		await userEvent.click(note.getByRole('button', { name: 'Sign in to Codex' }));
		// The server has no browser to open: it shows a code.
		await waitFor(() =>
			expect(terminal.other).toHaveBeenCalledWith({
				cmd: ['/usr/bin/codex', 'login', '--device-auth'],
				title: 'Sign in to Codex',
			})
		);
	});

	it('is changed on its own, next to another', async () => {
		cmd.aiAccounts.mockResolvedValue(
			only({
				anthropic: has(),
				openrouter: has({ name: 'Router', last4: '9KLM', state: 'unreachable' }),
			})
		);
		cmd.aiKeyStop.mockResolvedValue(shared());
		await show();
		const router = within(screen.getByRole('region', { name: 'Router' }));
		expect(router.getByText('Couldn’t reach OpenRouter')).toBeTruthy();
		await userEvent.click(router.getByRole('button', { name: 'Replace the key' }));
		await paste(OPENROUTER);
		expect(cmd.aiKeyTest).toHaveBeenCalledWith('openrouter', OPENROUTER);
		cmd.aiKeyShare.mockRejectedValue(new Error('ai_key_share: refused: no'));
		await userEvent.click(
			within(screen.getByRole('dialog')).getByRole('button', { name: 'Replace the key' })
		);
		expect(await screen.findByText(/OpenRouter turned this key down/)).toBeTruthy();
		await userEvent.keyboard('{Escape}');
		await userEvent.click(router.getByRole('button', { name: 'Stop sharing' }));
		const ask = within(screen.getByRole('dialog'));
		expect(ask.getByText(/OpenCode conversations and terminals/)).toBeTruthy();
		await userEvent.click(ask.getByRole('button', { name: 'Stop sharing' }));
		expect(cmd.aiKeyStop).toHaveBeenCalledWith('openrouter');
		expect(await screen.findByRole('button', { name: 'Share an OpenRouter key' })).toBeTruthy();
		expect(screen.getByRole('region', { name: 'Claude, Kola Studio' })).toBeTruthy();
	});

	it('has a start of its own for new work', async () => {
		cmd.aiAccounts.mockResolvedValue({
			...only({ openai: has(), openrouter: has() }),
			can_manage: false,
		});
		cmd.aiAccountDefault.mockResolvedValue(only({ openai: has(), openrouter: has() }));
		await show();
		const of = (name: string) =>
			within(
				screen.getByRole('group', {
					name: `New ${name} conversations and terminals start with`,
				})
			);
		expect(screen.queryByRole('group', { name: /Claude/ })).toBeNull();
		await userEvent.click(of('OpenCode').getByRole('radio', { name: 'Your own sign-in' }));
		expect(cmd.aiAccountDefault).toHaveBeenCalledWith('openrouter', 'own');
	});

	it('has sign-ins of one’s own beside it', async () => {
		cmd.aiAccounts.mockResolvedValue({ ...NONE, available: false, can_manage: false });
		cmd.detectAgents.mockResolvedValue([program('codex', false), program('opencode', false)]);
		await show();
		await userEvent.click(await screen.findByRole('button', { name: 'Sign in to Codex' }));
		await userEvent.click(button('Sign in to OpenCode'));
		await waitFor(() => expect(terminal.other).toHaveBeenCalledTimes(2));
		expect(terminal.other.mock.calls.map(([o]: never[]) => (o as { cmd: string[] }).cmd)).toEqual([
			['/usr/bin/codex', 'login'],
			['/usr/bin/opencode', 'auth', 'login'],
		]);
	});
});

describe('everyone else', () => {
	const member = { can_manage: false, people: [], agents: [] };

	it('sees the key they may use, with nothing to change on it', async () => {
		cmd.aiAccounts.mockResolvedValue({ ...shared(), ...member });
		await show();
		expect(screen.getByText('Claude, Kola Studio')).toBeTruthy();
		expect(screen.getByRole('link', { name: 'See spending' }).getAttribute('href')).toBe(
			'/settings/spending'
		);
		for (const name of ['Rename', 'Replace the key', 'Stop sharing', 'Change who can use it']) {
			expect(screen.queryByRole('button', { name })).toBeNull();
		}
	});

	it('is told when there is none, and offered nothing', async () => {
		cmd.aiAccounts.mockResolvedValue({ ...NONE, ...member });
		await show();
		expect(screen.getByText('There’s no shared key you can use')).toBeTruthy();
		expect(screen.queryByRole('button', { name: /^Share an? / })).toBeNull();
		expect(screen.queryByRole('radio')).toBeNull();
	});

	it('chooses what new work starts with', async () => {
		cmd.aiAccounts.mockResolvedValue({ ...shared(), ...member });
		cmd.aiAccountDefault.mockResolvedValue({
			...only({
				anthropic: { ...has(), me: { default: 'own', may_use_shared: true } },
			}),
			...member,
		});
		await show();
		const own = () => screen.getByRole<HTMLInputElement>('radio', { name: 'Your own sign-in' });
		expect(own().checked).toBe(false);
		await userEvent.click(own());
		expect(cmd.aiAccountDefault).toHaveBeenCalledWith('anthropic', 'own');
		await waitFor(() => expect(own().checked).toBe(true));
		cmd.aiAccountDefault.mockRejectedValue(new Error('forbidden: not now'));
		await userEvent.click(screen.getByRole('radio', { name: 'The shared key' }));
		expect(await screen.findByText('This wasn’t changed. Not now.')).toBeTruthy();
		expect(own().checked).toBe(true);
	});

	it('signs in to their own plan in a terminal', async () => {
		cmd.detectAgents.mockResolvedValue([{ id: 'claude-code', display: 'Claude', authed: false }]);
		cmd.aiAccounts.mockResolvedValue({ ...shared(), ...member });
		await show();
		expect(await screen.findByText('Not signed in')).toBeTruthy();
		// What isn't installed can't be signed in to.
		expect(screen.getAllByText('Not installed')).toHaveLength(2);
		await userEvent.click(button('Sign in with Claude'));
		expect(terminal.create).toHaveBeenCalledWith({ account: 'own' }, expect.any(String));
	});
});

describe('where it can’t be, or isn’t read', () => {
	it('says that it needs a server with accounts', async () => {
		cmd.aiAccounts.mockResolvedValue({ ...NONE, available: false, can_manage: false });
		await show();
		expect(screen.getByText('A shared key needs a server people sign in to')).toBeTruthy();
		expect(screen.getByText('Claude Code')).toBeTruthy();
		expect(screen.queryByText('What your new work starts with')).toBeNull();
	});

	it('reads again on a change, and after a failure', async () => {
		cmd.aiAccounts.mockRejectedValueOnce(new Error('store_unavailable: no store'));
		render(<AiAccountsPage />);
		expect(await screen.findByText('Couldn’t read the AI accounts')).toBeTruthy();
		await userEvent.click(button('Try again'));
		expect(await screen.findByRole('button', { name: 'Share a Claude key' })).toBeTruthy();
		cmd.aiAccounts.mockResolvedValue(shared());
		act(() => listeners.get('ai-accounts://changed')?.());
		expect(await screen.findByText('Claude, Kola Studio')).toBeTruthy();
	});
});
