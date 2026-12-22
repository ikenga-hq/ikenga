// `/iyke/mode` allow-list (G-STATE, g-state.md §5): the four v16 modes pass,
// pre-v16 names are normalized with a warning for one release, anything else
// is rejected.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ACTIVITY_MODES } from '@/lib/shell/shell-store';

import { makeLeaf } from '@/lib/panes/pane-reducer';
import { usePaneStore } from '@/lib/panes/pane-store';
import { sessionKey, useEditingStore } from '@/lib/editing/editing-store';
import { useTerminalStore } from '@/terminal/session-store';

import { closePaneForAgent, resolveIykeMode } from './control-listener';

// The listener module imports the terminal stack (xterm needs a canvas jsdom
// lacks); the allow-list under test doesn't touch it.
vi.mock('@/terminal/single-terminal', () => ({ createTerminalSession: vi.fn() }));

describe('resolveIykeMode', () => {
	let warn: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('accepts the four v16 modes as-is, without a warning', () => {
		expect(ACTIVITY_MODES).toEqual(['project', 'chi', 'ngwa', 'settings']);
		for (const m of ACTIVITY_MODES) {
			expect(resolveIykeMode(m)).toBe(m);
		}
		expect(warn).not.toHaveBeenCalled();
	});

	it('normalizes legacy mode names with a warning', () => {
		expect(resolveIykeMode('app')).toBe('project');
		expect(resolveIykeMode('files')).toBe('project');
		expect(resolveIykeMode('sessions')).toBe('project');
		expect(resolveIykeMode('artifact-grid')).toBe('project');
		expect(resolveIykeMode('pkg:com.ikenga.tasks')).toBe('project');
		expect(resolveIykeMode('pkgs')).toBe('ngwa');
		expect(warn).toHaveBeenCalledTimes(6);
		expect(String(warn.mock.calls[0]![0])).toContain('legacy mode name');
	});

	it('rejects garbage', () => {
		for (const m of [
			'mail',
			'studio',
			'PROJECT',
			'',
			' project',
			42,
			null,
			undefined,
			{},
			['chi'],
		]) {
			expect(resolveIykeMode(m)).toBeNull();
		}
		expect(warn).toHaveBeenCalled();
	});
});

describe('an agent closing a pane', () => {
	const running = { id: 't1', title: 'claude', status: 'running' as const, exitCode: null };
	const single = () => {
		const root = makeLeaf({ kind: 'route', path: '/' });
		usePaneStore.getState().hydrate({ root, focusedId: root.id, closedHistory: [] });
		return root.id;
	};

	it('is told what goes on without its tab, and ends nothing', async () => {
		single();
		useTerminalStore.setState({
			tabs: [
				{
					...running,
					spec: { cwd: '/w/web', cmd: ['bash'], wrap: {} },
					ptyId: 'p1',
					createdAt: 1,
					owner: { kind: 'sidepane' },
				},
			],
		});
		const s = usePaneStore.getState();
		s.splitFocused('horizontal');
		const pane = usePaneStore.getState().focusedId;
		s.addTab(pane, { kind: 'terminal', sessionId: 't1' });
		s.addTab(pane, { kind: 'artifact', path: '/w/a.md' });
		useEditingStore.getState().upsert(sessionKey('/w/a.md', pane), {
			path: '/w/a.md',
			paneId: pane,
			mounted: false,
			dirty: true,
			stash: { draft: 'x', base: 'y', meta: { eol: '\n', bom: false } },
		});
		expect(await closePaneForAgent(null)).toEqual({
			ok: true,
			still_running: [{ terminal_id: 't1', name: 'claude · web' }],
			ended: [],
			unsaved: ['/w/a.md'],
		});
		expect(useTerminalStore.getState().tabs[0]?.status).toBe('running');
		const kept = Object.values(useEditingStore.getState().sessions);
		expect(kept.map((k) => k.stash?.draft)).toEqual(['x']);
	});

	it('gives back a session that the studio showed, and ends nothing', async () => {
		single();
		useTerminalStore.setState({
			tabs: [
				{
					...running,
					spec: { cwd: '/w/web', cmd: ['bash'], wrap: {} },
					ptyId: 'p1',
					createdAt: 1,
					owner: { kind: 'sidepane' },
				},
			],
		});
		const s = usePaneStore.getState();
		s.splitFocused('horizontal');
		const pane = usePaneStore.getState().focusedId;
		s.addTab(pane, {
			kind: 'artifact-studio',
			path: '/w/a.html',
			density: 'loupe',
			attachedTerminalId: 't1',
		});
		useTerminalStore.getState().attachToStudio('t1', pane, '/w/a.html');
		expect(await closePaneForAgent(null)).toMatchObject({
			ok: true,
			still_running: [{ terminal_id: 't1' }],
			ended: [],
		});
		expect(useTerminalStore.getState().tabs[0]).toMatchObject({
			status: 'running',
			owner: { kind: 'sidepane' },
		});
	});

	it('is told when nothing was closed', async () => {
		single();
		expect(await closePaneForAgent(null)).toMatchObject({
			ok: false,
			error: expect.stringMatching(/last pane/),
		});
		expect(await closePaneForAgent('nope')).toMatchObject({
			ok: false,
			error: 'No pane nope.',
		});
	});
});
