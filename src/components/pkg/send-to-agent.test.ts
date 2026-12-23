import { beforeEach, describe, expect, it, vi } from 'vitest';

const fg = vi.hoisted(() => ({ snapshot: {} as Record<string, { name: string }> }));
const term = vi.hoisted(() => ({
	tabs: [] as Array<{ id: string; title: string; ptyId: string | null }>,
}));

vi.mock('@/lib/tauri-cmd', () => ({ ptyForegroundSnapshot: async () => fg.snapshot }));
vi.mock('@/terminal/session-store', () => ({
	useTerminalStore: { getState: () => ({ tabs: term.tabs }) },
}));

import { blockedAgentName, readableAgentTargets, stillReadableAgent } from './send-to-agent';

beforeEach(() => {
	fg.snapshot = {};
	term.tabs = [];
});

describe('readableAgentTargets', () => {
	it('returns terminals whose live foreground is a readable agent, not a shell', async () => {
		term.tabs = [
			{ id: 'a', title: 'Claude', ptyId: 'pty1' },
			{ id: 'b', title: 'Codex', ptyId: 'pty2' },
			{ id: 'c', title: 'Shell', ptyId: 'pty3' },
			{ id: 'd', title: 'No pty', ptyId: null },
		];
		fg.snapshot = {
			pty1: { name: 'claude' },
			pty2: { name: 'codex' },
			pty3: { name: 'bash' },
		};
		const t = await readableAgentTargets();
		expect(t.map((x) => x.sessionId)).toEqual(['a', 'b']);
		expect(t[0]).toMatchObject({ ptyId: 'pty1', title: 'Claude', foreground: 'claude' });
	});

	it('includes every readable engine (claude, codex, gemini, opencode)', async () => {
		term.tabs = [
			{ id: 'a', title: 'A', ptyId: 'p1' },
			{ id: 'b', title: 'B', ptyId: 'p2' },
			{ id: 'c', title: 'C', ptyId: 'p3' },
			{ id: 'd', title: 'D', ptyId: 'p4' },
		];
		fg.snapshot = {
			p1: { name: 'claude-code' },
			p2: { name: 'codex' },
			p3: { name: 'gemini' },
			p4: { name: 'opencode' },
		};
		expect((await readableAgentTargets()).map((x) => x.sessionId)).toEqual(['a', 'b', 'c', 'd']);
	});

	it('lists the preferred (focused) terminal first', async () => {
		term.tabs = [
			{ id: 'a', title: 'A', ptyId: 'pty1' },
			{ id: 'b', title: 'B', ptyId: 'pty2' },
		];
		fg.snapshot = { pty1: { name: 'claude' }, pty2: { name: 'codex' } };
		expect((await readableAgentTargets('b')).map((x) => x.sessionId)).toEqual(['b', 'a']);
		expect((await readableAgentTargets('a')).map((x) => x.sessionId)).toEqual(['a', 'b']);
	});

	it('is empty when only a shell or an unreadable agent is running', async () => {
		term.tabs = [
			{ id: 'a', title: 'A', ptyId: 'pty1' },
			{ id: 'b', title: 'B', ptyId: 'pty2' },
		];
		fg.snapshot = { pty1: { name: 'bash' }, pty2: { name: 'cursor-agent' } };
		expect(await readableAgentTargets()).toEqual([]);
	});
});

describe('stillReadableAgent', () => {
	it('is true only while that PTY is a readable agent', async () => {
		fg.snapshot = {
			pty1: { name: 'gemini' },
			pty2: { name: 'bash' },
			pty3: { name: 'cursor-agent' },
		};
		expect(await stillReadableAgent('pty1')).toBe(true);
		expect(await stillReadableAgent('pty2')).toBe(false);
		expect(await stillReadableAgent('pty3')).toBe(false);
		expect(await stillReadableAgent('gone')).toBe(false);
	});
});

describe('blockedAgentName', () => {
	it('names an unreadable agent in front, else null', async () => {
		term.tabs = [{ id: 'a', title: 'A', ptyId: 'pty1' }];
		fg.snapshot = { pty1: { name: 'cursor-agent' } };
		expect(await blockedAgentName()).toBe('cursor-agent');
		// A readable engine is a target, not "blocked".
		fg.snapshot = { pty1: { name: 'codex' } };
		expect(await blockedAgentName()).toBeNull();
		fg.snapshot = { pty1: { name: 'bash' } };
		expect(await blockedAgentName()).toBeNull();
	});
});
