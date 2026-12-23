import { beforeEach, describe, expect, it, vi } from 'vitest';

const cmd = vi.hoisted(() => ({
	ptyTerminalList: vi.fn(),
	sessionList: vi.fn(),
	chiList: vi.fn(),
	quitSchedules: vi.fn(),
	listWindows: vi.fn(),
}));
vi.mock('@/lib/tauri-cmd', async (real) => ({ ...(await real<object>()), ...cmd }));
const bridge = vi.hoisted(() => ({ daemonCall: vi.fn() }));
vi.mock('@/terminal/pty-bridge', async (real) => ({ ...(await real<object>()), ...bridge }));
const bus = vi.hoisted(() => {
	const on = new Map<string, Set<(e: { event: string; payload: unknown }) => void>>();
	return {
		listen: vi.fn(async (event: string, fn: (e: { event: string; payload: unknown }) => void) => {
			const set = on.get(event) ?? new Set();
			on.set(event, set.add(fn));
			return () => set.delete(fn);
		}),
		emit: vi.fn(async (event: string, payload: unknown) => {
			for (const fn of on.get(event) ?? []) fn({ event, payload });
		}),
	};
});
vi.mock('@/lib/transport', async (real) => ({ ...(await real<object>()), ...bus }));

import { sessionKey, useEditingStore } from '@/lib/editing/editing-store';
import { followDraft, keepDraft } from '@/lib/editing/kept-drafts';
import { type TerminalTab, useTerminalStore } from '@/terminal/session-store';
import { isNoMore, isNothing, lookAround } from './look';
import { answerMainWindow } from './windows';

const tab = (id: string, p: Partial<TerminalTab> = {}): TerminalTab => ({
	id,
	title: id,
	spec: { cwd: '/w/web', cmd: ['bash'] },
	claudeSessionId: null,
	ptyId: `p-${id}`,
	mode: 'ephemeral',
	status: 'running',
	exitCode: null,
	createdAt: 1,
	owner: { kind: 'sidepane' },
	...p,
});
const listed = (id: string, p: object = {}) => ({
	pty_id: `p-${id}`,
	terminal_id: id,
	status: 'running',
	at_prompt: false,
	...p,
});

beforeEach(() => {
	cmd.ptyTerminalList.mockResolvedValue([]);
	cmd.sessionList.mockResolvedValue([]);
	cmd.chiList.mockResolvedValue([]);
	cmd.quitSchedules.mockResolvedValue([]);
	cmd.listWindows.mockResolvedValue([{ label: 'main' }]);
	bridge.daemonCall.mockResolvedValue([]);
	useTerminalStore.setState({ tabs: [] });
	useEditingStore.setState({ sessions: {} });
});

describe('what leaving would end', () => {
	it('is nothing for shells at their prompt and what is over', async () => {
		useTerminalStore.setState({ tabs: [tab('a'), tab('b', { status: 'exited' })] });
		cmd.ptyTerminalList.mockResolvedValue([listed('a', { at_prompt: true })]);
		cmd.sessionList.mockResolvedValue([{ id: 's', state: 'idle', title: 'x' }]);
		cmd.chiList.mockResolvedValue([{ run_id: 'r', status: 'done', engine_id: 'codex' }]);
		expect(isNothing(await lookAround())).toBe(true);
	});

	it('finds every kind, tabs or not, and leaves out a run with its own process', async () => {
		useTerminalStore.setState({ tabs: [tab('a', { claudeSessionId: 'c1' })] });
		cmd.ptyTerminalList.mockResolvedValue([listed('a')]);
		bridge.daemonCall.mockResolvedValue([listed('kept', { label: 'scout' })]);
		cmd.sessionList.mockResolvedValue([
			{ id: 's1', state: 'running', title: 'Splits' },
			{ id: 's2', state: 'needs_you', title: null },
			{ id: 's3', state: 'in_terminal', title: 'T' },
		]);
		cmd.chiList.mockResolvedValue([
			{ run_id: 'r1', status: 'running', engine_id: 'codex', brief: 'Check it\nmore' },
			{ run_id: 'r2', status: 'running', engine_id: 'codex', pid: 42 },
		]);
		cmd.quitSchedules.mockResolvedValue([{ pkg_id: 'com.x', cron_id: 'nightly' }]);
		const around = await lookAround();
		expect(around.unsure).toBe(false);
		expect(around.running.map((r) => [r.kind, r.name])).toEqual([
			['terminal', expect.any(String)],
			['terminal', 'scout'],
			['conversation', 'Splits'],
			['conversation', 'A conversation'],
			['conversation', 'T'],
			['run', 'Check it'],
			['schedule', 'nightly'],
		]);
		expect(around.running[0]?.continues).toBe(true);
	});

	it('takes a daemon that isn’t there for one that keeps nothing', async () => {
		bridge.daemonCall.mockRejectedValue(new TypeError('Failed to fetch'));
		expect(isNothing(await lookAround())).toBe(true);
		// A tab it kept is another matter: how that one is can't be told.
		useTerminalStore.setState({ tabs: [tab('a', { mode: 'persistent' })] });
		expect((await lookAround()).running).toHaveLength(1);
		bridge.daemonCall.mockRejectedValue(new Error('HTTP 500'));
		expect((await lookAround()).unsure).toBe(true);
	});

	it('says so when something can’t be read', async () => {
		cmd.chiList.mockRejectedValue(new Error('locked'));
		const around = await lookAround();
		expect(around).toMatchObject({ running: [], unsure: true });
		expect(isNothing(around)).toBe(false);
	});

	it('counts edits here and in another window, which saves only when asked to', async () => {
		const path = '/w/a.md';
		useEditingStore.getState().upsert(sessionKey(path, 'p'), { path, paneId: 'p', dirty: true });
		expect((await lookAround()).unsaved).toEqual(['a.md']);
		// The same page answers for a window of its own in this test.
		cmd.listWindows.mockResolvedValue([{ label: 'main' }, { label: 'detached-1' }]);
		expect((await lookAround()).unsure).toBe(true);
		answerMainWindow();
		bus.emit.mockImplementationOnce(async (event, payload) => {
			const { id } = payload as { id: string };
			expect(event).toBe('quit://to-windows');
			expect(payload).toMatchObject({ save: false });
			await bus.emit('quit://from-window', {
				id,
				label: 'detached-1',
				unsaved: ['/w/b.md'],
				lost: ['/w/b.md'],
				problems: [],
			});
		});
		expect(await lookAround()).toMatchObject({ unsaved: ['a.md', 'b.md'], unsure: false });
	});
});

describe('which unsaved edits a restart brings back', () => {
	it('is those whose editor keeps them, as typed a moment ago', async () => {
		const kept = { path: '/w/kept.md', paneId: 'p' };
		const lost = { path: '/w/lost.md', paneId: 'p' };
		followDraft(kept.path, kept.paneId);
		for (const f of [kept, lost]) {
			useEditingStore.getState().upsert(sessionKey(f.path, f.paneId), { ...f, dirty: true });
		}
		keepDraft(kept.path, kept.paneId, {
			draft: 'new',
			base: 'old',
			meta: { eol: '\n', bom: false },
		});
		expect(await lookAround()).toMatchObject({
			unsaved: ['kept.md', 'lost.md'],
			lost: ['lost.md'],
		});
	});
});

describe('whether there is more than was agreed to', () => {
	const at = (keys: string[], unsaved: string[] = [], unsure = false) => ({
		running: keys.map((key) => ({ key, kind: 'run' as const, name: key })),
		unsaved,
		lost: [],
		unsure,
	});
	it('less is fine, more is not', () => {
		expect(isNoMore(at(['a']), at(['a', 'b'], ['x']))).toBe(true);
		expect(isNoMore(at(['c']), at(['a', 'b']))).toBe(false);
		expect(isNoMore(at([], ['x', 'x']), at([], ['x']))).toBe(false);
		expect(isNoMore(at([], [], true), at([]))).toBe(false);
	});
});
