import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const sessionModels = vi.hoisted(() => vi.fn());
vi.mock('@/lib/tauri-cmd', async (original) => ({
	...(await original<typeof import('@/lib/tauri-cmd')>()),
	sessionModels,
}));

import { EngineMenu } from './engine-menu';
import { byProvider, modelName } from './engine-models';

afterEach(() => {
	cleanup();
	sessionModels.mockReset();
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
