import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
	applyAgentHook,
	applySessionPlace,
	askSessionPlace,
	type TerminalTab,
	useTerminalStore,
} from '@/terminal/session-store';
import { isAgentLive } from '@/lib/actions/runner/chi';

import { replayOf } from './of-tab';

const m = vi.hoisted(() => ({ remote: true, places: vi.fn() }));
vi.mock('@/lib/transport', async (orig) => ({
	...(await orig<typeof import('@/lib/transport')>()),
	isRemoteWebSession: () => m.remote,
}));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	termHooksPlaces: m.places,
}));
vi.mock('@/lib/transport/sql-shim', () => ({
	default: { load: async () => Promise.reject(new Error('none')) },
}));

const ID = '11111111-2222-4333-8444-555555555555';
const RECORD = `/home/ada/.claude/projects/-home-ada-site/${ID}.jsonl`;
const wrap = { engine: 'claude' as const, shellTarget: 'wsl' as const, wslDistro: 'Ubuntu' };
const store = () => useTerminalStore.getState();
const tab = () => store().tabs[0] as TerminalTab;

function open(spec: Partial<TerminalTab['spec']> = { wrap }) {
	useTerminalStore.setState({ tabs: [] });
	const id = store().add({ cwd: 'C:\\work\\site', cmd: ['x'], ...spec });
	store().setStatus(id, 'running');
	return id;
}
const place = (terminal: string, event: string, over: object = {}) =>
	applySessionPlace({
		terminal,
		event,
		session: ID,
		record: RECORD,
		cwd: '/mnt/c/work/site',
		distro: 'Ubuntu-24.04',
		...over,
	});

beforeEach(() => useTerminalStore.setState({ tabs: [] }));

describe('a session in WSL', () => {
	it('is known by what its hook said, and by nothing else', () => {
		const id = open();
		expect(replayOf(tab(), true)).toMatchObject({ sessionId: null, wsl: 'unknown', live: true });
		place(id, 'SessionStart');
		expect(replayOf(tab(), true)).toEqual({
			sessionId: ID,
			cwd: '/mnt/c/work/site',
			live: true,
			wsl: { distro: 'Ubuntu-24.04', record: RECORD },
			unsure: false,
		});
		place(id, 'SessionEnd');
		expect(replayOf(tab(), true)).toMatchObject({ sessionId: ID, live: false });
	});

	it('is never typed into for that, nor taken for one that Claude has left', () => {
		const id = open();
		place(id, 'SessionStart');
		expect(isAgentLive(id)).toBe(false);
		expect(tab().claudeSessionId ?? null).toBeNull();
		expect(tab().lastClaudeSessionId ?? null).toBeNull();
	});

	it('is the new one after /clear, and over when its terminal is', () => {
		const id = open();
		place(id, 'SessionStart');
		place(id, 'SessionEnd');
		const next = '22222222-2222-4333-8444-555555555555';
		place(id, 'SessionStart', { session: next, record: RECORD.replace(ID, next) });
		// The end of the one before comes late.
		place(id, 'SessionEnd');
		expect(replayOf(tab(), true)).toMatchObject({ sessionId: next, live: true });
		store().setStatus(id, 'exited', 0);
		expect(replayOf(tab(), true)?.live).toBe(false);
		// A late one of a terminal that is over says nothing.
		place(id, 'SessionStart');
		expect(replayOf(tab(), true)?.sessionId).toBe(next);
	});

	it('is known where Windows has no Claude and the terminal went to WSL by itself', () => {
		const id = open({ wrap: { engine: 'claude' } });
		place(id, 'SessionStart', { distro: null });
		expect(replayOf(tab(), true)?.wsl).toEqual({ distro: null, record: RECORD });
	});

	it('keeps its distribution when the usual hook gets through as well', () => {
		const id = open();
		place(id, 'SessionStart');
		applyAgentHook({
			ikenga_terminal_id: id,
			hook_event_name: 'SessionStart',
			session_id: ID,
			transcript_path: RECORD,
		});
		expect(replayOf(tab(), true)?.wsl).toEqual({ distro: 'Ubuntu-24.04', record: RECORD });
		expect(isAgentLive(id)).toBe(true);
	});

	it('that began before is one of which nobody knows where it is', () => {
		const id = open();
		store().setClaudeSessionId(id, ID);
		expect(replayOf(tab(), true)?.wsl).toBe('unknown');
	});
});

describe('a session here', () => {
	it('on ikenga-server is known by the same message, without its folder', () => {
		const id = open({ wrap: { engine: 'claude' } });
		place(id, 'SessionStart', { wsl: false, cwd: undefined, distro: undefined });
		expect(replayOf(tab(), true)).toEqual({
			sessionId: ID,
			cwd: 'C:\\work\\site',
			live: true,
			wsl: null,
			unsure: false,
		});
		expect(isAgentLive(id)).toBe(false);
	});

	it('is asked for by a page that wasn’t there when it began', async () => {
		const id = open({ wrap: undefined });
		const there = { terminal: id, session: ID, record: '/x', wsl: false };
		m.places.mockResolvedValue({ [id]: { ...there, event: 'SessionStart' } });
		expect(replayOf(tab(), false)).toBeNull();
		await askSessionPlace(id);
		expect(replayOf(tab(), false)).toMatchObject({ sessionId: ID, live: true, wsl: null });
		// It is known now.
		await askSessionPlace(id);
		expect(m.places).toHaveBeenCalledTimes(1);

		const over = open({ wrap: undefined });
		m.places.mockResolvedValue({ [over]: { ...there, terminal: over, event: 'SessionEnd' } });
		await askSessionPlace(over);
		expect(replayOf(tab(), false)).toMatchObject({ sessionId: ID, live: false });

		// The desktop hears all of its own, and an older server knows no such question.
		const third = open({ wrap: undefined });
		m.places.mockRejectedValue(new Error('unknown command'));
		await askSessionPlace(third);
		m.places.mockClear();
		m.remote = false;
		await askSessionPlace(third);
		m.remote = true;
		expect(m.places).not.toHaveBeenCalled();
		expect(replayOf(tab(), false)).toBeNull();
	});

	it('is looked for in the usual folder', () => {
		const id = open({ wrap: { engine: 'claude' } });
		store().setClaudeSessionId(id, ID);
		// It could be in WSL if this is Windows.
		expect(replayOf(tab(), true)).toMatchObject({ wsl: null, unsure: true, live: true });
		expect(replayOf(tab(), false)).toMatchObject({ wsl: null, unsure: false });
		applyAgentHook({
			ikenga_terminal_id: id,
			hook_event_name: 'SessionStart',
			session_id: ID,
			transcript_path: 'C:\\Users\\ada\\.claude\\projects\\p\\x.jsonl',
		});
		expect(replayOf(tab(), true)).toMatchObject({ wsl: null, unsure: false });
	});

	it('of another engine has none', () => {
		open({ wrap: { engine: 'codex' } });
		expect(replayOf(tab(), true)).toBeNull();
		open({ wrap: undefined });
		expect(replayOf(tab(), true)).toBeNull();
	});
});
