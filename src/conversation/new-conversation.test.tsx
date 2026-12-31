import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cmd = vi.hoisted(() => ({
	detectAgents: vi.fn(),
	projectList: vi.fn(),
	projectGetActive: vi.fn(),
	sessionCreate: vi.fn(),
	sessionDelete: vi.fn(),
	aiAccounts: vi.fn(),
	sessionModels: vi.fn(),
	spendingOverview: vi.fn(),
}));
const outside = vi.hoisted(() => ({ settings: vi.fn(), access: vi.fn() }));
vi.mock('@/lib/tauri-cmd', async (original) => ({
	...(await original<typeof import('@/lib/tauri-cmd')>()),
	...cmd,
}));
vi.mock('@/lib/settings/client', () => ({ readSettingsFile: outside.settings }));
vi.mock('@/lib/access/client', () => ({ accessStatus: outside.access }));
vi.mock('./session-files', () => ({
	uploadAttachment: vi.fn(async (_s: string, f: File) => ({
		attachmentId: `up-${f.name}`,
		name: f.name,
		size: 1,
		mime: '',
		path: '',
	})),
	removeAttachment: vi.fn(async () => {}),
}));

type Reply = { type: string; code?: string; message?: string } | 'closed' | null;
const wire = vi.hoisted(() => ({ reply: null as unknown, sent: [] as unknown[][] }));
vi.mock('@/lib/transport/chat-client', () => ({
	ChatWebSocketClient: class {
		constructor(
			private id: string,
			private onMessage: (m: unknown) => void,
			private onStatus: (s: { state: string }) => void
		) {}
		sendPrompt(text: string, files: string[]) {
			wire.sent.push([this.id, text, files]);
			return 'c1';
		}
		connect() {
			this.onStatus({ state: 'connecting' });
			const reply = wire.reply as Reply;
			if (reply === 'closed') this.onStatus({ state: 'disconnected' });
			else if (reply) this.onMessage({ re: 'prompt', client_id: 'c1', ...reply });
		}
		disconnect() {
			this.onStatus({ state: 'disconnected' });
		}
	},
}));

import { findModel } from '@/lib/model-catalog';
import { queryClient } from '@/lib/query-client';
import { clearDraft, getDraft, NEW } from './drafts';
import { NewConversation } from './new-conversation';

const claude = { id: 'claude-code', display: 'Claude Code', authed: true };
const access = (caps: string[], tier = 'full') => ({
	share: null,
	caps,
	credential: { via: 'device', tier },
});

const none = { shared: null, me: { default: 'own', may_use_shared: false } };
/** One shared key, for `provider`. */
const accounts = (me: object = {}, key: object = {}, provider = 'anthropic') => ({
	available: true,
	can_manage: false,
	providers: {
		anthropic: none,
		openai: none,
		openrouter: none,
		[provider]: {
			shared: {
				name: 'Kola Studio',
				last4: '4Q7A',
				use: { kind: 'everyone' },
				state: 'working',
				...key,
			},
			me: { default: 'shared', may_use_shared: true, ...me },
		},
	},
	people: [],
	agents: [],
});

beforeEach(() => {
	queryClient.clear();
	cmd.aiAccounts.mockReset().mockResolvedValue({
		...accounts(),
		available: false,
		providers: { anthropic: none, openai: none, openrouter: none },
	});
	cmd.spendingOverview.mockReset().mockResolvedValue({
		me: 'nkem',
		people: [{ id: 'nkem', limit_usd: 80, extra_usd: 0, spent_usd: 12.05 }],
	});
	wire.sent = [];
	wire.reply = { type: 'ack' };
	cmd.detectAgents.mockResolvedValue([claude, { ...claude, id: 'codex' }]);
	cmd.projectList.mockResolvedValue([
		{ id: 'p1', display_name: 'web-app', root_path: '/w/app' },
		{ id: 'p2', display_name: 'docs', root_path: '/w/docs' },
	]);
	cmd.projectGetActive.mockResolvedValue({ id: 'p1' });
	cmd.sessionCreate.mockReset().mockResolvedValue({ id: 's9' });
	cmd.sessionDelete.mockReset().mockResolvedValue(undefined);
	outside.settings.mockResolvedValue({ personal: { workspace: { conversations: true } } });
	outside.access.mockResolvedValue(access(['dispatch', 'approve']));
});
afterEach(() => {
	cleanup();
	clearDraft(NEW);
	clearDraft('s9');
});

const open = async (props = {}) => {
	const onCreated = vi.fn();
	await act(async () => {
		render(<NewConversation onCreated={onCreated} {...props} />);
	});
	return onCreated;
};
const select = (name: string) => screen.getByLabelText(name, { exact: false }) as HTMLSelectElement;
const write = (value: string) =>
	fireEvent.change(screen.getByLabelText(/First message/), { target: { value } });
const start = () =>
	act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Start' })));

describe('NewConversation', () => {
	it('offers only engines the server can hold a conversation with', async () => {
		const others = ['gemini-cli', 'opencode', 'codex'].map((id) => ({ ...claude, id }));
		cmd.detectAgents.mockResolvedValue([claude, ...others]);
		await open();
		expect([...select('Engine').options].map((o) => o.text)).toEqual([
			'Claude',
			'OpenCode',
			'Codex',
		]);
	});

	it('starts one with the engine that was chosen', async () => {
		cmd.detectAgents.mockResolvedValue([claude, { ...claude, id: 'opencode' }]);
		await open();
		fireEvent.change(select('Engine'), { target: { value: 'opencode' } });
		expect(screen.getByLabelText('First message to OpenCode')).toBeTruthy();
		write('Fix it');
		await start();
		expect(cmd.sessionCreate.mock.calls[0][0].engineId).toBe('opencode');
	});

	it.each([
		['opencode', 'OpenCode', 'opencode auth login'],
		['codex', 'Codex', 'codex login'],
	])('says how to sign in to %s when it is the one engine there is', async (id, name, command) => {
		cmd.detectAgents.mockResolvedValue([{ ...claude, id, authed: false }]);
		await open();
		expect(screen.getByRole('status').textContent).toContain(`${name} isn’t signed in`);
		expect(screen.getByRole('status').textContent).toContain(command);
	});

	it('creates it in the project, uploads, sends the message, then leaves', async () => {
		const onCreated = await open({ projectId: 'p2' });
		fireEvent.change(document.querySelector('[data-attach="any"]')!, {
			target: { files: [new File(['x'], 'a.txt')] },
		});
		expect(cmd.sessionCreate).not.toHaveBeenCalled();
		write('Fix it');
		await start();
		expect(cmd.sessionCreate).toHaveBeenCalledWith({
			engineId: 'claude-code',
			mode: 'default',
			projectId: 'p2',
			cwd: '/w/docs',
		});
		expect(wire.sent).toEqual([['s9', 'Fix it', ['up-a.txt']]]);
		expect(onCreated).toHaveBeenCalledWith('s9');
		expect(getDraft(NEW).text).toBe('');
	});

	describe('while the first message is written', () => {
		beforeEach(() => void vi.useFakeTimers({ shouldAdvanceTime: true }));
		afterEach(() => void vi.useRealTimers());
		const wait = (ms = 500) => act(() => vi.advanceTimersByTimeAsync(ms));

		it('gets Claude ready, once, and sends to that one', async () => {
			const onCreated = await open({ projectId: 'p2' });
			await wait();
			expect(cmd.sessionCreate).not.toHaveBeenCalled();
			write('F');
			write('Fix it');
			await wait();
			await start();
			expect(cmd.sessionCreate).toHaveBeenCalledTimes(1);
			expect(cmd.sessionCreate.mock.calls[0][0]).toEqual({
				engineId: 'claude-code',
				mode: 'default',
				projectId: 'p2',
				cwd: '/w/docs',
				ahead: true,
			});
			expect(wire.sent).toEqual([['s9', 'Fix it', []]]);
			expect(onCreated).toHaveBeenCalledWith('s9');
			cleanup();
			expect(cmd.sessionDelete).not.toHaveBeenCalled();
		});

		it('takes it back for other settings, after a long break, and on leaving', async () => {
			let made = 0;
			cmd.sessionCreate.mockImplementation(async () => ({ id: `n${++made}` }));
			await open({ projectId: 'p1' });
			write('Fix it');
			await wait();
			fireEvent.change(select('Project'), { target: { value: 'p2' } });
			await wait();
			expect(cmd.sessionDelete.mock.calls).toEqual([['n1']]);
			expect(cmd.sessionCreate.mock.calls[1][0].cwd).toBe('/w/docs');
			await wait(10 * 60_000);
			write('Fix it now');
			await wait();
			expect(cmd.sessionDelete.mock.calls).toEqual([['n1'], ['n2']]);
			cleanup();
			expect(cmd.sessionDelete.mock.calls).toEqual([['n1'], ['n2'], ['n3']]);
			expect(made).toBe(3);
		});

		it('starts as ever when that didn’t work, and leaves other engines alone', async () => {
			cmd.sessionCreate.mockRejectedValueOnce('session_create: internal: no');
			const onCreated = await open();
			write('Fix it');
			await wait();
			expect(screen.queryByRole('alert')).toBeNull();
			await start();
			expect(cmd.sessionCreate.mock.calls[1][0]).not.toHaveProperty('ahead');
			expect(onCreated).toHaveBeenCalledWith('s9');
			cleanup();
			cmd.sessionCreate.mockClear();
			await open();
			fireEvent.change(select('Engine'), { target: { value: 'codex' } });
			write('Fix it');
			await wait();
			expect(cmd.sessionCreate).not.toHaveBeenCalled();
		});
	});

	it('keeps the message when it is refused, and does not create a second one', async () => {
		wire.reply = { type: 'error', code: 'engine_missing', message: 'Claude didn’t start.' };
		const onCreated = await open();
		write('Fix it');
		await start();
		expect(screen.getByRole('alert').textContent).toBe('Claude didn’t start.');
		expect(getDraft(NEW).text).toBe('Fix it');
		wire.reply = { type: 'ack' };
		await start();
		expect(cmd.sessionCreate).toHaveBeenCalledTimes(1);
		expect(onCreated).toHaveBeenCalledWith('s9');
		cleanup();
		expect(cmd.sessionDelete).not.toHaveBeenCalled();
	});

	it('takes back an empty one when the person leaves', async () => {
		wire.reply = { type: 'error', code: 'x', message: 'No.' };
		await open();
		write('Fix it');
		await start();
		cleanup();
		expect(cmd.sessionDelete).toHaveBeenCalledWith('s9');
	});

	it('goes there with a draft when it can’t tell whether the message arrived', async () => {
		wire.reply = 'closed';
		const onCreated = await open();
		write('Fix it');
		await start();
		expect(onCreated).toHaveBeenCalledWith('s9');
		expect(getDraft('s9').text).toBe('Fix it');
	});

	it('says when conversations are off, before or after trying', async () => {
		outside.settings.mockResolvedValueOnce({ personal: { workspace: {} } });
		await open();
		expect(screen.getByText('Conversations are turned off')).toBeTruthy();
		cleanup();
		cmd.sessionCreate.mockRejectedValue('session_create: disabled: Conversations are off.');
		await open();
		write('Fix it');
		await start();
		expect(screen.getByText('Conversations are turned off')).toBeTruthy();
	});

	it('says why there is no engine', async () => {
		cmd.detectAgents.mockResolvedValue([{ ...claude, id: 'gemini-cli' }]);
		await open();
		expect(screen.getByText('No engine is installed')).toBeTruthy();
		cmd.detectAgents.mockResolvedValue([claude]);
		await act(
			async () => void fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
		);
		expect(select('Engine').value).toBe('claude-code');
	});

	describe('starts as the settings say', () => {
		const usual = (engines: object) =>
			outside.settings.mockResolvedValue({
				personal: { workspace: { conversations: true }, engines },
			});
		const signedIn = { ...access(['dispatch', 'approve']), credential: { via: 'session' } };
		const skips = { claudeConversationMode: 'bypassPermissions' };
		const sent = () => cmd.sessionCreate.mock.calls[0]?.[0];

		it('with that model and mode, for Claude only', async () => {
			cmd.detectAgents.mockResolvedValue([claude, { ...claude, id: 'codex' }]);
			usual({ claudeModel: 'opus', claudeConversationMode: 'acceptEdits' });
			await open();
			expect(screen.getByRole('button', { name: /Opus.*mode Accept edits/ })).toBeTruthy();
			fireEvent.change(select('Engine'), { target: { value: 'codex' } });
			expect(screen.getByRole('button', { name: /mode Ask first/ })).toBeTruthy();
			fireEvent.change(select('Engine'), { target: { value: 'claude-code' } });
			write('Fix it');
			await start();
			expect(sent()).toMatchObject({ mode: 'auto', model: findModel('opus')?.id });
		});

		it('says the usual effort, and sends only one that was chosen', async () => {
			usual({ claudeEffort: 'high' });
			await open();
			fireEvent.keyDown(screen.getByRole('button', { name: /^Model/ }), { key: 'Enter' });
			const kept = await screen.findByRole('menuitemradio', { name: /^Default/ });
			expect(kept.textContent).toContain('High, as set in Settings');
			fireEvent.click(screen.getByRole('menuitemradio', { name: 'Max' }));
			expect(screen.getByRole('button', { name: /effort Max/ })).toBeTruthy();
			write('Fix it');
			await start();
			expect(sent()).toMatchObject({ effort: 'max' });
		});

		it('says that it skips everything, has the way back, and only a person starts it', async () => {
			usual(skips);
			outside.access.mockResolvedValue(signedIn);
			await open();
			expect(screen.getByRole('note').textContent).toContain('without asking, as you set');
			const button = screen.getByRole('button', { name: 'Start' });
			expect(button.closest('[data-person-only]')).not.toBeNull();
			write('Fix it');
			// A script's key press.
			await act(
				async () => void fireEvent.keyDown(screen.getByLabelText(/First message/), { key: 'Enter' })
			);
			expect(sent()).toBeUndefined();
			fireEvent.click(screen.getByRole('button', { name: 'Ask first' }));
			expect(screen.queryByRole('note')).toBeNull();
			await start();
			expect(sent().mode).toBe('default');
		});

		it('but asks first on a linked phone, and says why', async () => {
			usual(skips);
			await open();
			expect(screen.getByRole('note').textContent).toContain('Asks first here');
			write('Fix it');
			await start();
			expect(sent().mode).toBe('default');
		});

		it('and waits until it is known who asks', async () => {
			usual(skips);
			outside.access.mockReturnValue(new Promise(() => {}));
			await open();
			write('Fix it');
			await start();
			expect(sent()).toBeUndefined();
		});
	});

	it('a looser mode needs permission to approve', async () => {
		outside.access.mockResolvedValue(access(['dispatch'], 'dispatch'));
		await open();
		fireEvent.keyDown(screen.getByRole('button', { name: /mode Ask first/ }), { key: 'Enter' });
		const item = (name: RegExp) => screen.findByRole('menuitemradio', { name });
		expect((await item(/Accept edits/)).getAttribute('aria-disabled')).toBe('true');
		expect((await item(/Plan only/)).getAttribute('aria-disabled')).toBeNull();
	});

	it('a view-only device can’t start one', async () => {
		outside.access.mockResolvedValue(access(['sessions'], 'view'));
		await open();
		expect(screen.getByText(/This device is set to Watch/)).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
	});

	it('says nothing of accounts where there is no shared key', async () => {
		await open();
		expect(screen.queryByLabelText('Runs on', { exact: false })).toBeNull();
		write('Hi');
		await start();
		expect(cmd.sessionCreate.mock.calls[0][0]).not.toHaveProperty('account');
	});

	it('starts on the person’s default, and on the other one when they choose it', async () => {
		cmd.aiAccounts.mockResolvedValue(accounts());
		await open();
		await screen.findByLabelText('Runs on', { exact: false });
		expect(select('Runs on').value).toBe('shared');
		expect(await screen.findByText('You have $67.95 left of your limit this month.')).toBeTruthy();
		fireEvent.change(select('Runs on'), { target: { value: 'own' } });
		expect(screen.getByText(/isn’t counted towards a limit here/)).toBeTruthy();
		write('Hi');
		await start();
		expect(cmd.sessionCreate).toHaveBeenCalledWith(expect.objectContaining({ account: 'own' }));
	});

	it('asks only where that engine has a shared key', async () => {
		cmd.aiAccounts.mockResolvedValue(accounts());
		await open();
		fireEvent.change(select('Engine'), { target: { value: 'codex' } });
		expect(screen.queryByLabelText('Runs on', { exact: false })).toBeNull();
		write('Hi');
		await start();
		expect(cmd.sessionCreate.mock.calls[0][0]).not.toHaveProperty('account');
	});

	it('runs Codex on the shared OpenAI key, without a sign-in there', async () => {
		cmd.detectAgents.mockResolvedValue([claude, { ...claude, id: 'codex', authed: false }]);
		cmd.aiAccounts.mockResolvedValue(accounts({}, {}, 'openai'));
		await open();
		await waitFor(() => expect(select('Engine').options).toHaveLength(2));
		expect(screen.queryByLabelText('Runs on', { exact: false })).toBeNull();
		fireEvent.change(select('Engine'), { target: { value: 'codex' } });
		expect(select('Runs on').value).toBe('shared');
		fireEvent.change(select('Runs on'), { target: { value: 'own' } });
		expect(screen.getAllByText(/You’re not signed in to Codex here/).length).toBeGreaterThan(0);
		fireEvent.change(select('Runs on'), { target: { value: 'shared' } });
		write('Hi');
		await start();
		expect(cmd.sessionCreate).toHaveBeenCalledWith(
			expect.objectContaining({ engineId: 'codex', account: 'shared' })
		);
	});

	it('asks OpenCode for the models of the account it will run on, and keeps none of the other’s', async () => {
		cmd.detectAgents.mockResolvedValue([{ ...claude, id: 'opencode' }]);
		cmd.aiAccounts.mockResolvedValue(accounts({ default: 'own' }, {}, 'openrouter'));
		cmd.sessionModels.mockImplementation(async (_engine: string, _cwd: string, account: string) =>
			account === 'shared' ? ['openrouter/acme/big'] : ['acme/own']
		);
		await open();
		await screen.findByLabelText('Runs on', { exact: false });
		const models = () =>
			fireEvent.keyDown(screen.getByRole('button', { name: /mode Ask first/ }), { key: 'Enter' });
		models();
		fireEvent.click(await screen.findByRole('menuitemradio', { name: 'own' }));
		await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
		fireEvent.change(select('Runs on'), { target: { value: 'shared' } });
		expect(screen.getByRole('button', { name: /^Default model/ })).toBeTruthy();
		models();
		fireEvent.click(await screen.findByRole('menuitemradio', { name: 'acme/big' }));
		write('Hi');
		await start();
		expect(cmd.sessionCreate).toHaveBeenCalledWith(
			expect.objectContaining({ account: 'shared', model: 'openrouter/acme/big' })
		);
	});

	it('lets someone without a sign-in of their own start on the shared key, not on their own', async () => {
		cmd.detectAgents.mockResolvedValue([{ ...claude, authed: false }]);
		cmd.aiAccounts.mockResolvedValue(accounts());
		await open();
		await screen.findByLabelText('Runs on', { exact: false });
		write('Hi');
		fireEvent.change(select('Runs on'), { target: { value: 'own' } });
		expect(screen.getAllByText(/You’re not signed in to Claude here/).length).toBeGreaterThan(0);
		await start();
		expect(cmd.sessionCreate).not.toHaveBeenCalled();
		fireEvent.change(select('Runs on'), { target: { value: 'shared' } });
		await start();
		expect(cmd.sessionCreate).toHaveBeenCalledWith(expect.objectContaining({ account: 'shared' }));
	});

	it('says when the shared key was turned down, and keeps a refusal in view', async () => {
		cmd.aiAccounts.mockResolvedValue(accounts({}, { state: 'refused' }));
		cmd.sessionCreate.mockRejectedValue(
			new Error('session_create: shared_key: The shared key can’t be used now.')
		);
		await open();
		expect(await screen.findByText(/The owner has to replace it/)).toBeTruthy();
		write('Hi');
		await start();
		expect(screen.getByText('The shared key can’t be used now.')).toBeTruthy();
	});
});
