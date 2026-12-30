// What a terminal runs on: chosen for it, kept when it starts again, and never
// said for anything but Claude.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	ptySpawn: spawn,
	ptyListen: async () => () => {},
	ptyDaemonInfo: async () => null,
}));

import type { AgentWrapOpts } from './claude-wrap';
import { Pty } from './pty-bridge';
import type { TerminalTab } from './session-store';
import { buildSpawnOpts } from './spawn-opts';

const tab = (wrap: AgentWrapOpts | undefined, over: Partial<TerminalTab> = {}): TerminalTab => ({
	id: 't1',
	title: 'claude',
	spec: { cwd: '/w', cmd: ['claude'], wrap },
	ptyId: null,
	status: 'spawning',
	exitCode: null,
	createdAt: 0,
	owner: { kind: 'sidepane' },
	...over,
});

beforeEach(() => spawn.mockReset().mockResolvedValue('p1'));

describe('the account of a terminal', () => {
	it('is the one that was chosen, also when it is resumed', () => {
		expect(buildSpawnOpts(tab({ account: 'own' }), 't1').account).toBe('own');
		const resumed = tab({ account: 'shared' }, { claudeSessionId: 's1' });
		expect(buildSpawnOpts(resumed, 't1').account).toBe('shared');
	});

	it('is left to the default when nobody chose', () => {
		expect(buildSpawnOpts(tab({}), 't1')).not.toHaveProperty('account');
		expect(buildSpawnOpts(tab(undefined), 't1')).not.toHaveProperty('account');
		const codex = tab({ engine: 'codex', account: 'shared' });
		expect(buildSpawnOpts(codex, 't1')).not.toHaveProperty('account');
	});

	it('reaches the host', async () => {
		await Pty.spawn(buildSpawnOpts(tab({ account: 'shared' }), 't1'));
		expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ account: 'shared' }));
	});
});
