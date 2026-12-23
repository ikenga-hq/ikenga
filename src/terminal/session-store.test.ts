import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ptySpawn, ptyTerminalList, settingsGet, type TerminalDescriptor } from '@/lib/tauri-cmd';
import { __resetShareModeForTests, setShareMode } from '@/lib/transport';
import { canResumeTab, openTabPty, stripSecretEnv, useTerminalStore } from './session-store';
import { buildSpawnOpts } from './spawn-opts';

// The store loads the SQL shim lazily on persist; mocking it
// keeps the tests offline. Failure to load falls back to localStorage
// (also fine in jsdom).
vi.mock('@/lib/transport/sql-shim', () => ({
	default: {
		load: async () => {
			throw new Error('sql disabled in tests');
		},
	},
}));

// `rehydrateFromDb` now reconciles against live PTYs and may respawn tabs.
vi.mock('@/lib/tauri-cmd', () => ({
	ptyTerminalList: vi.fn().mockResolvedValue([]),
	settingsGet: vi.fn().mockResolvedValue(null),
	ptySpawn: vi.fn().mockResolvedValue('pty-test'),
	ptyListen: vi.fn().mockResolvedValue(() => {}),
	ptyKill: vi.fn().mockResolvedValue(undefined),
}));

function reset() {
	useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false, restoreError: null });
}

describe('useTerminalStore ownership', () => {
	beforeEach(reset);

	it('add() defaults owner to sidepane', () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id)!;
		expect(tab.owner).toEqual({ kind: 'sidepane' });
	});

	it('attachToStudio transitions ownership to studio', () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		const res = useTerminalStore.getState().attachToStudio(id, 'pane-1', '/a.html');
		expect(res).toEqual({ ok: true });
		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id)!;
		expect(tab.owner).toEqual({ kind: 'studio', paneId: 'pane-1', artifactPath: '/a.html' });
	});

	it('re-attach from same pane succeeds idempotently', () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().attachToStudio(id, 'pane-1', '/a.html');
		const res = useTerminalStore.getState().attachToStudio(id, 'pane-1', '/a.html');
		expect(res).toEqual({ ok: true });
	});

	it('re-attach from different pane returns conflict', () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().attachToStudio(id, 'pane-1', '/a.html');
		const res = useTerminalStore.getState().attachToStudio(id, 'pane-2', '/b.html');
		expect(res).toEqual({ ok: false, requiresConfirm: true, previousPaneId: 'pane-1' });
		// Ownership must NOT have changed on a refused attach.
		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id)!;
		expect(tab.owner).toMatchObject({ kind: 'studio', paneId: 'pane-1' });
	});

	it('force-attach from different pane overrides', () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().attachToStudio(id, 'pane-1', '/a.html');
		const res = useTerminalStore
			.getState()
			.attachToStudio(id, 'pane-2', '/b.html', { force: true });
		expect(res).toEqual({ ok: true });
		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id)!;
		expect(tab.owner).toEqual({ kind: 'studio', paneId: 'pane-2', artifactPath: '/b.html' });
	});

	it('detachFromStudio restores sidepane ownership', () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().attachToStudio(id, 'pane-1', '/a.html');
		useTerminalStore.getState().detachFromStudio(id);
		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id)!;
		expect(tab.owner).toEqual({ kind: 'sidepane' });
	});

	it('detach on already-sidepane is a no-op', () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().detachFromStudio(id);
		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id)!;
		expect(tab.owner).toEqual({ kind: 'sidepane' });
	});

	it('findStudioAttachment returns the right tab', () => {
		const a = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		const b = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['claude'] });
		useTerminalStore.getState().attachToStudio(b, 'pane-9', '/x.html');
		expect(useTerminalStore.getState().findStudioAttachment('pane-9')?.id).toBe(b);
		expect(useTerminalStore.getState().findStudioAttachment('pane-1')).toBeNull();
		// `a` was never attached.
		expect(useTerminalStore.getState().tabs.find((t) => t.id === a)!.owner.kind).toBe('sidepane');
	});
});

describe('rehydrateFromDb & auto-resume', () => {
	beforeEach(() => {
		reset();
		localStorage.clear();
	});

	it('restores previously running tabs with spawning status', async () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().setStatus(id, 'running');

		// Force persist synchronously to localStorage
		await useTerminalStore.getState().persistToDb();

		// Reset in-memory state
		useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });

		// Rehydrate from stored state
		await useTerminalStore.getState().rehydrateFromDb();

		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id);
		expect(tab).toBeDefined();
		expect(tab?.status).toBe('spawning');
		expect(tab?.wasRunning).toBe(true);
		expect(tab?.ptyId).toBeNull();
	});

	it('keeps manually exited tabs as exited on rehydrate', async () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().setStatus(id, 'exited', 0);

		await useTerminalStore.getState().persistToDb();
		useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });

		await useTerminalStore.getState().rehydrateFromDb();

		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id);
		expect(tab).toBeDefined();
		expect(tab?.status).toBe('exited');
		expect(tab?.wasRunning).toBe(false);
	});

	it('updateCwd updates the tab spec cwd', () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().updateCwd(id, '/new/working/dir');
		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id);
		expect(tab?.spec.cwd).toBe('/new/working/dir');
	});

	it('reconciles live PTYs on rehydrate and marks them running', async () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().setStatus(id, 'running');
		await useTerminalStore.getState().persistToDb();

		useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });

		const live: TerminalDescriptor[] = [
			{
				terminal_id: id,
				pty_id: 'pty-123',
				title: 'bash',
				label: null,
				cwd: '/tmp',
				argv: ['bash'],
				status: 'running',
				pid: 42,
				foreground_command: null,
				owner_agent_id: null,
			},
		];
		vi.mocked(ptyTerminalList).mockResolvedValueOnce(live);

		await useTerminalStore.getState().rehydrateFromDb();

		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id);
		expect(tab?.status).toBe('running');
		expect(tab?.ptyId).toBe('pty-123');
		expect(tab?.wasRunning).toBe(true);
	});

	it('respawns unmatched running tabs when no live PTY matches', async () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().setStatus(id, 'running');
		await useTerminalStore.getState().persistToDb();

		useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });

		vi.mocked(ptyTerminalList).mockResolvedValueOnce([]);
		vi.mocked(settingsGet).mockResolvedValueOnce('true');

		await useTerminalStore.getState().rehydrateFromDb();

		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id);
		expect(tab?.status).toBe('spawning');
		expect(tab?.ptyId).toBeNull();
	});

	it('auto-respawns restored tabs when resume setting is on', async () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().setStatus(id, 'running');

		await useTerminalStore.getState().persistToDb();
		useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });

		vi.mocked(settingsGet).mockResolvedValueOnce('true');

		// rehydrate sets status to 'spawning' and kicks off respawnTab.
		await useTerminalStore.getState().rehydrateFromDb();

		// The tab starts as spawning; let the background spawn resolve.
		expect(useTerminalStore.getState().tabs.find((t) => t.id === id)?.status).toBe('spawning');

		// Poll rather than sleeping a fixed interval: respawnTab resolves on its
		// own schedule, and a hardcoded wait is a race that a loaded CI runner
		// loses — this assertion failed in CI at 10ms while passing locally.
		await vi.waitFor(() => {
			const t = useTerminalStore.getState().tabs.find((x) => x.id === id);
			expect(t?.status).toBe('running');
		});

		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id);
		expect(tab?.ptyId).toBe('pty-test');
	});

	it('opens one PTY when auto-resume races the tab mounting', async () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().setStatus(id, 'running');
		await useTerminalStore.getState().persistToDb();
		useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });

		vi.mocked(settingsGet).mockResolvedValueOnce('true');
		vi.mocked(ptySpawn).mockClear();

		// Kicks off respawnTab in the background.
		await useTerminalStore.getState().rehydrateFromDb();
		const restored = useTerminalStore.getState().tabs.find((t) => t.id === id);
		if (!restored) throw new Error('tab not restored');

		// What SingleTerminal does on mount — and again on every re-render that
		// replaces the tab object — while the resume spawn is still in flight.
		const [a, b] = await Promise.all([openTabPty(restored), openTabPty(restored)]);
		await vi.waitFor(() => {
			expect(useTerminalStore.getState().tabs.find((t) => t.id === id)?.status).toBe('running');
		});

		expect(a).toBe(b);
		expect(ptySpawn).toHaveBeenCalledTimes(1);
	});

	it('does not auto-respawn when resume setting is off', async () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().setStatus(id, 'running');

		await useTerminalStore.getState().persistToDb();
		useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });

		vi.mocked(settingsGet).mockResolvedValueOnce('false');
		await useTerminalStore.getState().rehydrateFromDb();

		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id);
		expect(tab?.status).toBe('spawning');
		expect(tab?.ptyId).toBeNull();
	});

	it('after a restart an agent waits to be asked, also after a second one', async () => {
		const id = useTerminalStore
			.getState()
			.add({ cwd: '/tmp', cmd: ['claude'], wrap: { engine: 'claude' } });
		useTerminalStore.getState().setStatus(id, 'running');
		for (let restart = 0; restart < 2; restart++) {
			await useTerminalStore.getState().persistToDb();
			useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });
			vi.mocked(settingsGet).mockResolvedValueOnce('false');
			await useTerminalStore.getState().rehydrateFromDb();
			expect(useTerminalStore.getState().tabs[0]).toMatchObject({
				status: 'exited',
				waits: true,
			});
		}
		useTerminalStore.getState().setStatus(id, 'spawning');
		expect(useTerminalStore.getState().tabs[0]?.waits).toBeUndefined();
	});

	it('persists and restores claudeSessionId + wrap opts for resume', async () => {
		const id = useTerminalStore.getState().add({
			cwd: '/tmp',
			cmd: ['claude'],
			wrap: { engine: 'claude', permissionMode: 'plan' },
		});
		useTerminalStore.getState().setClaudeSessionId(id, 'sess-789');
		useTerminalStore.getState().setStatus(id, 'running');

		await useTerminalStore.getState().persistToDb();
		useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });

		vi.mocked(ptyTerminalList).mockResolvedValueOnce([]);
		await useTerminalStore.getState().rehydrateFromDb();

		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id);
		expect(tab?.claudeSessionId).toBe('sess-789');
		expect(tab?.spec.wrap).toMatchObject({ engine: 'claude', permissionMode: 'plan' });
		expect(tab).toMatchObject({ status: 'exited', waits: true });
	});

	it('an exited agent tab can still resume its conversation, after an app restart too', async () => {
		const store = () => useTerminalStore.getState();
		const id = store().add({
			cwd: '/tmp',
			cmd: ['claude'],
			wrap: { engine: 'claude', prompt: 'Start the work' },
		});
		const tab = () => store().tabs.find((t) => t.id === id)!;
		expect(canResumeTab(tab())).toBe(false);
		store().setClaudeSessionId(id, 'sess-1');
		// PTY exit, as `openTabPty` records it.
		store().setClaudeSessionId(id, null);
		store().setStatus(id, 'exited', 0);
		expect(tab().claudeSessionId).toBeNull();
		expect(canResumeTab(tab())).toBe(true);

		await store().persistToDb();
		useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });
		vi.mocked(ptyTerminalList).mockResolvedValueOnce([]);
		await store().rehydrateFromDb();
		expect(tab().status).toBe('exited');
		expect(canResumeTab(tab())).toBe(true);

		store().resumeConversation(id);
		expect(tab()).toMatchObject({ status: 'spawning', agentLive: false, ptyId: null });
		const script = buildSpawnOpts(tab(), id).cmd.join(' ');
		expect(script).toMatch(/'--resume' 'sess-1'/);
		// The opening prompt is not sent into the conversation a second time.
		expect(script).not.toContain('Start the work');
	});

	it('gives an agent its opening prompt once, whatever starts the tab again', async () => {
		const store = () => useTerminalStore.getState();
		const add = () =>
			store().add({
				cwd: '/tmp',
				cmd: ['claude'],
				wrap: { engine: 'claude', prompt: 'Deploy it' },
			});
		const script = (id: string) =>
			buildSpawnOpts(store().tabs.find((t) => t.id === id)!, id).cmd.join(' ');

		const id = add();
		await openTabPty(store().tabs.find((t) => t.id === id)!);
		const { cmd } = vi.mocked(ptySpawn).mock.lastCall![0] as { cmd: string[] };
		expect(cmd.join(' ')).toContain('Deploy it');
		// "start a new conversation" on this tab, and any later respawn.
		expect(script(id)).not.toContain('Deploy it');

		// One that never started keeps it, so trying again still sends it.
		const waiting = add();
		vi.mocked(ptySpawn).mockRejectedValueOnce(new Error('no pty'));
		await openTabPty(store().tabs.find((t) => t.id === waiting)!).catch(() => {});
		expect(script(waiting)).toContain('Deploy it');

		// Saved mid-start or by an older version, then the app restarts.
		store().setClaudeSessionId(waiting, 'sess-9');
		await store().persistToDb();
		useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });
		vi.mocked(ptyTerminalList).mockResolvedValueOnce([]);
		await store().rehydrateFromDb();
		expect(store().tabs.find((t) => t.id === waiting)?.waits).toBe(true);
		expect(script(waiting)).toMatch(/'--resume' 'sess-9'/);
		expect(script(waiting)).not.toContain('Deploy it');
	});

	it('offers no resume for a plain shell or an engine without a resume flag', () => {
		const store = useTerminalStore.getState();
		const shell = store.add({ cwd: '/tmp', cmd: ['bash'] });
		const gemini = store.add({ cwd: '/tmp', cmd: ['gemini'], wrap: { engine: 'gemini' } });
		for (const id of [shell, gemini]) {
			store.setClaudeSessionId(id, 'sess-x');
			expect(canResumeTab(useTerminalStore.getState().tabs.find((t) => t.id === id)!)).toBe(false);
		}
	});

	it('preserves ptyId and mode for persistent tabs and restores them in running state', async () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().setPtyId(id, 'pty-persistent-456', 'persistent');
		useTerminalStore.getState().setStatus(id, 'running');

		await useTerminalStore.getState().persistToDb();
		useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });

		vi.mocked(ptyTerminalList).mockResolvedValueOnce([]);
		await useTerminalStore.getState().rehydrateFromDb();

		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id);
		expect(tab).toBeDefined();
		expect(tab?.mode).toBe('persistent');
		expect(tab?.ptyId).toBe('pty-persistent-456');
		expect(tab?.status).toBe('running');
		expect(tab?.wasRunning).toBe(true);
	});

	it('drops ptyId for ephemeral tabs across reload (Contract G-01)', async () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().setPtyId(id, 'pty-ephemeral-123', 'ephemeral');
		useTerminalStore.getState().setStatus(id, 'running');

		await useTerminalStore.getState().persistToDb();
		useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });

		vi.mocked(ptyTerminalList).mockResolvedValueOnce([]);
		await useTerminalStore.getState().rehydrateFromDb();

		const tab = useTerminalStore.getState().tabs.find((t) => t.id === id);
		expect(tab).toBeDefined();
		expect(tab?.mode).toBe('ephemeral');
		expect(tab?.ptyId).toBeNull();
		expect(tab?.status).toBe('spawning');
	});
});

describe('stripSecretEnv (ADR-013 §Addendum Decision 3)', () => {
	it('drops credential-shaped keys', () => {
		const out = stripSecretEnv({
			ANTHROPIC_API_KEY: 'sk-ant-xxx',
			OPENAI_API_KEY: 'sk-xxx',
			GEMINI_API_KEY: 'g-xxx',
			GITHUB_TOKEN: 'ghp_xxx',
			AWS_SECRET_ACCESS_KEY: 'aws-xxx',
			DB_PASSWORD: 'hunter2',
			CLIENT_SECRET: 'cs-xxx',
			SESSION_TOKEN: 'st-xxx',
		});
		expect(out).toEqual({});
	});

	it('keeps non-secret keys', () => {
		const out = stripSecretEnv({
			PATH: '/usr/bin',
			TERM: 'xterm-256color',
			LANG: 'en_US.UTF-8',
			MY_FEATURE_FLAG: '1',
		});
		expect(out).toEqual({
			PATH: '/usr/bin',
			TERM: 'xterm-256color',
			LANG: 'en_US.UTF-8',
			MY_FEATURE_FLAG: '1',
		});
	});

	it('mixes: strips only the secret-shaped ones', () => {
		const out = stripSecretEnv({ PATH: '/usr/bin', NPM_TOKEN: 'npm-xxx', NODE_ENV: 'production' });
		expect(out).toEqual({ PATH: '/usr/bin', NODE_ENV: 'production' });
	});

	it('passes through undefined', () => {
		expect(stripSecretEnv(undefined)).toBeUndefined();
	});
});

describe('rehydrate: a failed read is not "no saved terminals"', () => {
	beforeEach(() => {
		reset();
		localStorage.clear();
	});

	it('an unreadable saved list reports an error and is not overwritten by the next save', async () => {
		localStorage.setItem('terminal.tabs', '{corrupt');

		await useTerminalStore.getState().rehydrateFromDb();

		const err = useTerminalStore.getState().restoreError;
		expect(err?.holdsSave).toBe(true);
		expect(err?.message).toMatch(/Couldn't restore your previous terminals/);

		// A new tab this session must not clobber the unreadable saved list.
		useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		await useTerminalStore.getState().persistToDb();
		expect(localStorage.getItem('terminal.tabs')).toBe('{corrupt');

		// Resume saving first copies the unreadable list to a side key (D-12),
		// says where it went, and only then saves the open terminals.
		await useTerminalStore.getState().resumeSaving();
		const notice = useTerminalStore.getState().restoreError;
		expect(notice?.holdsSave).toBe(false);
		expect(notice?.backupKey).toMatch(/^terminal\.tabs\.unreadable-\d+$/);
		expect(notice?.message).toContain(notice?.backupKey ?? '<none>');
		expect(localStorage.getItem(notice?.backupKey ?? '')).toBe('{corrupt');
		await useTerminalStore.getState().persistToDb();
		expect(localStorage.getItem('terminal.tabs')).not.toBe('{corrupt');

		useTerminalStore.getState().dismissRestoreError();
		expect(useTerminalStore.getState().restoreError).toBeNull();
	});

	it('Resume saving stays paused when the backup copy cannot be written', async () => {
		localStorage.setItem('terminal.tabs', '{corrupt');
		await useTerminalStore.getState().rehydrateFromDb();
		useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });

		const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
			throw new Error('quota exceeded');
		});
		try {
			await useTerminalStore.getState().resumeSaving();
		} finally {
			setItem.mockRestore();
		}
		const notice = useTerminalStore.getState().restoreError;
		expect(notice?.holdsSave).toBe(true);
		expect(notice?.message).toMatch(/Couldn't back up .*quota exceeded/);
		await useTerminalStore.getState().persistToDb();
		expect(localStorage.getItem('terminal.tabs')).toBe('{corrupt');
	});

	it('Resume saving restores a list that reads fine by now instead of overwriting it', async () => {
		// First read fails transiently (e.g. a locked store).
		const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
			throw new Error('store locked');
		});
		const saved = [
			{
				id: 'saved-1',
				title: 'one',
				spec: { cwd: '/a', cmd: ['bash'] },
				status: 'exited',
				exitCode: 0,
				createdAt: 1,
			},
			{
				id: 'saved-2',
				title: 'two',
				spec: { cwd: '/b', cmd: ['bash'] },
				status: 'exited',
				exitCode: 0,
				createdAt: 2,
			},
		];
		localStorage.setItem('terminal.tabs', JSON.stringify(saved));
		await useTerminalStore.getState().rehydrateFromDb();
		getItem.mockRestore();
		expect(useTerminalStore.getState().restoreError?.holdsSave).toBe(true);
		const openNow = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });

		await useTerminalStore.getState().resumeSaving();

		expect(useTerminalStore.getState().restoreError).toBeNull();
		const ids = useTerminalStore.getState().tabs.map((t) => t.id);
		expect(ids).toEqual([openNow, 'saved-1', 'saved-2']);
		// No backup was made of a readable list.
		expect(Object.keys(localStorage).filter((k) => k.includes('.unreadable-'))).toEqual([]);
		await useTerminalStore.getState().persistToDb();
		const persisted = JSON.parse(localStorage.getItem('terminal.tabs') ?? '[]') as { id: string }[];
		expect(persisted.map((t) => t.id)).toEqual([openNow, 'saved-1', 'saved-2']);
	});

	it('a failed resume-setting read is reported, and nothing is respawned', async () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().setStatus(id, 'running');
		await useTerminalStore.getState().persistToDb();
		useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });

		vi.mocked(settingsGet).mockRejectedValueOnce(new Error('settings store locked'));
		vi.mocked(ptySpawn).mockClear();
		await useTerminalStore.getState().rehydrateFromDb();

		const err = useTerminalStore.getState().restoreError;
		expect(err?.holdsSave).toBe(false);
		expect(err?.message).toContain('settings store locked');
		expect(useTerminalStore.getState().tabs.find((t) => t.id === id)?.status).toBe('spawning');
		expect(ptySpawn).not.toHaveBeenCalled();
	});

	it("in a share the Owner's resume setting is not read and no notice is raised", async () => {
		const id = useTerminalStore.getState().add({ cwd: '/tmp', cmd: ['bash'] });
		useTerminalStore.getState().setStatus(id, 'running');
		await useTerminalStore.getState().persistToDb();
		useTerminalStore.setState({ tabs: [], activeId: null, rehydrated: false });

		setShareMode({
			projectKey: '0190a1b2-c3d4-7e5f-8a6b-1c2d3e4f5a6b/ruby-jobs',
			projectId: 'ruby-jobs',
			projectName: 'Ruby jobs',
			ownerUsername: 'ruby',
			role: 'operator',
			scope: 'project',
		});
		try {
			// What the broker answers for an Owner's personal setting inside a share.
			vi.mocked(settingsGet).mockClear();
			vi.mocked(settingsGet).mockRejectedValue(new Error('forbidden'));
			vi.mocked(ptySpawn).mockClear();
			await useTerminalStore.getState().rehydrateFromDb();

			expect(settingsGet).not.toHaveBeenCalled();
			expect(useTerminalStore.getState().restoreError).toBeNull();
			expect(ptySpawn).not.toHaveBeenCalled();
		} finally {
			vi.mocked(settingsGet).mockReset();
			vi.mocked(settingsGet).mockResolvedValue(null);
			setShareMode(null);
			__resetShareModeForTests();
		}
	});

	it('an empty store is a clean empty restore with no error', async () => {
		await useTerminalStore.getState().rehydrateFromDb();
		expect(useTerminalStore.getState().restoreError).toBeNull();
		expect(useTerminalStore.getState().tabs).toEqual([]);
	});
});
