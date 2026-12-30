import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { sessionModels, detectAgents } = vi.hoisted(() => ({
	sessionModels: vi.fn(),
	detectAgents: vi.fn(),
}));
vi.mock('@/lib/tauri-cmd', async (original) => ({
	...(await original<typeof import('@/lib/tauri-cmd')>()),
	sessionModels,
	detectAgents,
}));

import { EngineMenu } from './engine-menu';
import { byProvider, modelName } from './engine-models';
import { companyOf } from './engines';

afterEach(() => {
	cleanup();
	sessionModels.mockReset();
	detectAgents.mockReset();
});

const menu = (props: Partial<Parameters<typeof EngineMenu>[0]> = {}) => {
	const onModel = vi.fn();
	render(
		<EngineMenu
			engine="opencode"
			cwd="/w/app"
			account={null}
			model={null}
			canSetModel
			onModel={onModel}
			mode="default"
			modes={['default', 'plan', 'auto']}
			modeBlocked={() => null}
			onMode={vi.fn()}
			touch={false}
			disabled={false}
			{...props}
		/>
	);
	return onModel;
};
const open = () => fireEvent.keyDown(screen.getByRole('button'), { key: 'Enter' });

describe('models of an engine that brings its own', () => {
	it('asks for them only when the menu opens, in the folder, and only once', async () => {
		sessionModels.mockResolvedValue(['acme/big', 'acme/small', 'local/llama/3']);
		const onModel = menu();
		expect(screen.getByRole('button').textContent).toBe('Default modelAsk first');
		expect(sessionModels).not.toHaveBeenCalled();
		open();
		expect((await screen.findByRole('status')).textContent).toContain('Asking');
		fireEvent.click(await screen.findByRole('menuitemradio', { name: 'llama/3' }));
		expect(onModel).toHaveBeenCalledWith('local/llama/3');
		expect(sessionModels.mock.calls).toEqual([['opencode', '/w/app', null]]);
		await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
		open();
		await screen.findByText('acme');
		expect(sessionModels).toHaveBeenCalledTimes(1);
	});

	it('asks again for another account, which can have others', async () => {
		sessionModels.mockImplementation(async (_engine, _cwd, account) => [`${account}-model`]);
		menu({ cwd: '/w/both', account: 'own' });
		open();
		await screen.findByText('own-model');
		cleanup();
		menu({ cwd: '/w/both', account: 'shared' });
		open();
		await screen.findByText('shared-model');
		expect(screen.queryByText('own-model')).toBeNull();
	});

	it('says why there are none, and still offers the modes', async () => {
		sessionModels.mockRejectedValue(
			'session_models: engine_failed: OpenCode didn’t list its models.'
		);
		menu({ cwd: '/w/other', model: 'acme/big' });
		expect(screen.getByRole('button', { name: 'Model big, mode Ask first' })).toBeTruthy();
		open();
		await screen.findByText('OpenCode didn’t list its models.');
		expect(screen.getAllByRole('menuitemradio')).toHaveLength(3);
	});

	it('does not ask for Claude’s', () => {
		menu({ engine: 'claude-code' });
		open();
		expect(screen.getAllByRole('menuitemradio').length).toBeGreaterThan(3);
		expect(sessionModels).not.toHaveBeenCalled();
	});

	it('keeps a provider’s models together, under its name', () => {
		expect(byProvider(['a/x', 'b/y', 'a/z', 'plain'])).toEqual([
			['a', ['a/x', 'a/z']],
			['b', ['b/y']],
			[null, ['plain']],
		]);
		expect(modelName('a/b/c')).toBe('b/c');
		expect(modelName('gpt-5.5')).toBe('GPT-5.5');
		expect(modelName('gpt-6.1-sol')).toBe('GPT-6.1 Sol');
		expect(modelName('openai/gpt-5.5')).toBe('gpt-5.5');
	});
});

describe('going on with another engine', () => {
	const here = (id: string, more = {}) => ({ id, authed: true, unavailable: null, ...more });
	const others = (more = {}) => ({ onEngine: vi.fn(), blocked: null, fresh: false, ...more });
	const other = (name: string) => screen.findByRole('menuitem', { name: new RegExp(`^${name}`) });
	const ready = async (name: string) => {
		const item = await other(name);
		await waitFor(() => expect(item.getAttribute('aria-disabled')).toBeNull());
		return item;
	};
	const claude = { engine: 'claude-code', model: 'claude-sonnet-5' };

	it('is not there before a conversation exists', () => {
		menu(claude);
		open();
		expect(screen.queryByText('Continue with another engine')).toBeNull();
		expect(detectAgents).not.toHaveBeenCalled();
	});

	it('asks for its models only when it is opened, and says who gets what before it goes', async () => {
		detectAgents.mockResolvedValue([here('codex')]);
		sessionModels.mockResolvedValue(['gpt-5.5']);
		const o = others();
		menu({ ...claude, others: o, mode: 'autoReview', modes: ['default', 'autoReview'] });
		open();
		const codex = await ready('Codex');
		expect(sessionModels).not.toHaveBeenCalled();
		fireEvent.click(codex);
		fireEvent.click(await screen.findByRole('menuitem', { name: 'GPT-5.5' }));
		const sure = await screen.findByRole('dialog', { name: 'Continue with GPT-5.5?' });
		expect(sure.textContent).toContain('normally OpenAI');
		expect(sure.textContent).toContain('Codex asks first, as “Auto” doesn’t go along.');
		expect(o.onEngine).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole('button', { name: 'Stay with Claude' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(o.onEngine).not.toHaveBeenCalled();

		open();
		fireEvent.click(await screen.findByRole('menuitem', { name: 'Default model' }));
		fireEvent.click(await screen.findByRole('button', { name: 'Continue with Codex' }));
		expect(o.onEngine).toHaveBeenCalledWith('codex', null);
	});

	it('needs no question while nothing has been said', async () => {
		detectAgents.mockResolvedValue([here('codex')]);
		sessionModels.mockResolvedValue([]);
		const o = others({ fresh: true });
		menu({ ...claude, others: o });
		open();
		fireEvent.click(await ready('Codex'));
		fireEvent.click(await screen.findByRole('menuitem', { name: 'Default model' }));
		expect(o.onEngine).toHaveBeenCalledWith('codex', null);
		expect(screen.queryByRole('dialog')).toBeNull();
	});

	it('asks before OpenCode goes to another provider, and not within one', async () => {
		detectAgents.mockResolvedValue([]);
		sessionModels.mockResolvedValue(['acme/big', 'acme/small', 'openai/gpt']);
		const onModel = menu({ cwd: '/w/three', model: 'acme/big', others: others() });
		open();
		fireEvent.click(await screen.findByRole('menuitemradio', { name: 'small' }));
		expect(onModel).toHaveBeenCalledWith('acme/small');
		await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
		open();
		fireEvent.click(await screen.findByRole('menuitemradio', { name: 'gpt' }));
		const sure = await screen.findByRole('dialog', { name: 'Continue with gpt?' });
		expect(sure.textContent).toContain('normally OpenAI');
		expect(onModel).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByRole('button', { name: 'Continue with gpt' }));
		expect(onModel).toHaveBeenLastCalledWith('openai/gpt');
	});

	it('says why one can’t be chosen', async () => {
		detectAgents.mockResolvedValue([here('codex', { authed: false })]);
		menu({ ...claude, others: others() });
		open();
		const codex = await other('Codex');
		await waitFor(() => expect(codex.textContent).toContain('Run codex login'));
		expect((await other('OpenCode')).textContent).toContain('Not installed');
		fireEvent.click(codex);
		expect(screen.queryByRole('group', { name: 'Models of Codex' })).toBeNull();
	});

	it('needs no sign-in for one that had the conversation on a shared key', async () => {
		detectAgents.mockResolvedValue([here('claude-code', { authed: false })]);
		menu({ others: others({ shares: ['claude-code'] }) });
		open();
		await ready('Claude');
	});

	it('asks for the sign-in where it is not', async () => {
		detectAgents.mockResolvedValue([here('claude-code', { authed: false })]);
		menu({ others: others() });
		open();
		const item = await other('Claude');
		await waitFor(() => expect(item.textContent).toContain('Not signed in'));
	});

	it('names the company behind a model', () => {
		expect(companyOf('claude-code', null)).toBe('Anthropic');
		expect(companyOf('opencode', 'openrouter/x/y')).toBe('OpenRouter');
		expect(companyOf('opencode', 'my-own/x')).toBe('my-own');
		expect(companyOf('opencode', null)).toBeNull();
	});
});
