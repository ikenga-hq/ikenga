// Every start of a Claude terminal goes by the setting of that moment, and the terminal
// says from then on how it was started.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	asks: false as boolean | null | Error,
	more: {} as object,
	spawned: [] as { cmd: string[]; label: string }[],
	share: null as unknown,
}));
vi.mock('./pty-bridge', async (o) => ({
	...(await o<object>()),
	Pty: {
		spawn: vi.fn(async (opts: { cmd: string[]; label: string }) => {
			h.spawned.push(opts);
			throw new Error('far enough');
		}),
		attach: vi.fn(),
	},
}));
vi.mock('@/shell/companion/seat-actions', () => ({ openSessionInPane: vi.fn() }));
vi.mock('@/lib/transport', async (o) => ({ ...(await o<object>()), currentShare: () => h.share }));
vi.mock('@/lib/tauri-cmd', async (o) => ({
	...(await o<object>()),
	fsStat: async () => ({ isDir: true }),
	settingsReadFile: vi.fn(async (scope: string) => {
		expect(scope).toBe('personal');
		if (h.asks instanceof Error) throw h.asks;
		return h.asks === null
			? null
			: { effective: { engines: { claudeTerminalsAsk: h.asks, ...h.more } }, personal: {} };
	}),
}));

import { findModel } from '@/lib/model-catalog';
import type { PastSession } from '@/lib/tauri-cmd';
import type { Item } from '@/shell/past-sessions/model';
import { resumePast } from '@/shell/past-sessions/resume';
import { bringBack, openTabPty, type TerminalTab, useTerminalStore } from './session-store';
import { createClaudeTerminalSession } from './single-terminal';

const FLAG = '--dangerously-skip-permissions';
/** The last command, without the shell's quotes. */
const last = () => (h.spawned.at(-1)?.cmd.join(' ') ?? '').replaceAll("'", '');
const tabs = () => useTerminalStore.getState().tabs;
const wrapOf = (id: string) => tabs().find((t) => t.id === id)?.spec.wrap;
const start = async (id: string) => {
	const tab = tabs().find((t) => t.id === id) as TerminalTab;
	await openTabPty(tab).catch(() => {});
};

beforeEach(() => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	h.asks = false;
	h.more = {};
	h.share = null;
	h.spawned = [];
	useTerminalStore.setState({ tabs: [] });
});
afterEach(() => vi.restoreAllMocks());

it('works without asking unless it is set, and a later start follows the setting then', async () => {
	const id = createClaudeTerminalSession({ cwd: '/w' });
	await start(id);
	expect(last()).toContain(FLAG);
	expect(wrapOf(id)?.asks).toBe(false);

	h.asks = true;
	// It says how it was started, not what is set now.
	expect(wrapOf(id)?.asks).toBe(false);
	await bringBack(id);
	expect(last()).toContain('claude');
	expect(last()).not.toContain(FLAG);
	expect(h.spawned.at(-1)?.label).not.toContain(FLAG);
	expect(wrapOf(id)?.asks).toBe(true);

	h.asks = false;
	await bringBack(id);
	expect(last()).toContain(FLAG);
	expect(wrapOf(id)?.asks).toBe(false);
});

it('starts with the mode, model and effort that are set, and keeps its model', async () => {
	const { id: opus } = findModel('opus') as { id: string };
	h.asks = true;
	h.more = { claudeTerminalMode: 'plan', claudeModel: 'opus', claudeEffort: 'high' };
	const id = createClaudeTerminalSession({ cwd: '/w' });
	await start(id);
	expect(last()).toContain('--permission-mode plan');
	expect(last()).toContain(`--model ${opus}`);
	expect(last()).toContain('--effort high');

	h.asks = false;
	h.more = { claudeTerminalMode: 'plan', claudeModel: 'haiku' };
	await bringBack(id);
	expect(last()).toContain(FLAG);
	expect(last()).not.toContain('--permission-mode');
	expect(last()).toContain(`--model ${opus}`);
	expect(last()).not.toContain('--effort');
});

it('names no model for a past session, which goes on with its own', async () => {
	h.asks = true;
	h.more = { claudeTerminalMode: 'plan', claudeModel: 'opus', claudeEffort: 'high' };
	resumePast(
		{ name: 'Past', path: '/w', project: null } as Item,
		{ session: 'past', folder: '/w', there: true, away: false, wsl: null } as PastSession
	);
	await start(tabs()[0]?.id as string);
	expect(last()).toContain('--resume past');
	expect(last()).not.toContain('--model');
	expect(last()).toContain('--permission-mode plan');
	expect(last()).toContain('--effort high');
});

it('takes no odd word from the file', async () => {
	h.asks = true;
	h.more = { claudeTerminalMode: 'bypassPermissions', claudeEffort: 'x; ls' };
	await start(createClaudeTerminalSession({ cwd: '/w' }));
	expect(last()).not.toContain('bypassPermissions');
	expect(last()).not.toContain('--effort');
});

it.each([
	['the read fails', new Error('no'), null],
	['there is no answer', null, null],
	['in someone else’s project', false, { scope: 'project' }],
])('asks first when %s', async (_, asks, share) => {
	h.asks = asks;
	h.share = share;
	const id = createClaudeTerminalSession({ cwd: '/w' });
	await start(id);
	expect(last()).not.toContain(FLAG);
	expect(wrapOf(id)?.asks).toBe(true);
});

it('is nobody else’s matter: other engines and shells start as ever', async () => {
	h.asks = true;
	const add = useTerminalStore.getState().add;
	const codex = add({ cwd: '/w', cmd: ['codex'], wrap: { engine: 'codex' } }, 'codex');
	await start(codex);
	expect(last()).toContain('codex');
	expect(wrapOf(codex)).not.toHaveProperty('asks');
	const shell = add({ cwd: '/w', cmd: ['zsh'] }, 'zsh');
	await start(shell);
	expect(last()).toBe('zsh');
});
