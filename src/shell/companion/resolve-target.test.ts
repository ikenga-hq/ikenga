// C1 — resolveTarget(target).send(text, context): PTY inject for a live
// terminal, chiRun for a `new` / `persistent` target, chiResume for a
// headless session (spec §5.3).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const terminalSay = vi.fn(async () => ({ queued: false }));
const chiRun = vi.fn(async () => ({ run_id: 'run-1', status: 'queued' }));
const chiResume = vi.fn(async () => ({ run_id: 'run-9', status: 'running' }));
vi.mock('@/lib/tauri-cmd', () => ({
	terminalSay: (...a: unknown[]) => terminalSay(...(a as [])),
	chiRun: (...a: unknown[]) => chiRun(...(a as [])),
	chiResume: (...a: unknown[]) => chiResume(...(a as [])),
}));

const ptys = new Map<
	string,
	{
		id: string;
		mode: 'ephemeral' | 'persistent';
		exited: boolean;
	}
>();
vi.mock('@/terminal/pty-registry', () => ({
	getPty: (id: string) => ptys.get(id),
}));

const terminalTabs: Array<Record<string, unknown>> = [];
vi.mock('@/terminal/session-store', () => ({
	useTerminalStore: { getState: () => ({ tabs: terminalTabs }) },
}));

const shellState = {
	defaultEngineId: 'claude-code' as string | null,
	activeProject: { id: 'p1', root_path: '/work/royalti-co', extra_roots: [] },
};
vi.mock('@/lib/shell/shell-store', () => ({
	useShellStore: { getState: () => shellState },
}));

vi.mock('@/lib/panes/pane-store', () => ({
	usePaneStore: {
		getState: () => ({
			focusedId: 'leaf-1',
			root: {
				type: 'leaf',
				id: 'leaf-1',
				activeTabIdx: 0,
				tabs: [{ kind: 'route', path: '/files' }],
			},
		}),
	},
}));

import {
	NO_ENGINE_REASON,
	QUEUED_TEXT,
	contextCommentLine,
	currentDispatchContext,
	resolveTarget,
	seatWrapOpts,
} from './resolve-target';
import { useSeatNotice } from './seat-notice';
import { buildAgentArgs } from '@/terminal/claude-wrap';

const ctx = { project: '/work/royalti-co', focusedView: '/files' };

beforeEach(() => {
	ptys.clear();
	terminalTabs.length = 0;
	shellState.defaultEngineId = 'claude-code';
	terminalSay.mockClear();
	chiRun.mockClear();
	chiResume.mockClear();
});

afterEach(() => {
	vi.clearAllMocks();
});

describe('resolveTarget — live terminal (PTY inject)', () => {
	it('writes the text into the PTY with the context prepended as a comment line', async () => {
		ptys.set('term-a', { id: 'pty-7', mode: 'ephemeral', exited: false });
		terminalTabs.push({ id: 'term-a', spec: { cwd: '/', cmd: ['bash'] }, status: 'running' });

		const r = resolveTarget({ kind: 'session', session_id: 'term-a' });
		expect(r.kind).toBe('pty');
		await r.send('git status', ctx);

		expect(terminalSay).toHaveBeenCalledTimes(1);
		expect(terminalSay).toHaveBeenCalledWith('pty-7', {
			text: 'git status',
			context: '# ikenga · project /work/royalti-co · view /files',
			launched: null,
			person: true,
		});
		expect(chiRun).not.toHaveBeenCalled();
		expect(chiResume).not.toHaveBeenCalled();
	});

	it('rejects when it wasn’t sent, and says so when it is queued', async () => {
		ptys.set('term-1', { id: 'pty-1', mode: 'persistent', exited: false });
		const to = resolveTarget({ kind: 'session', session_id: 'term-1' });
		terminalSay.mockRejectedValueOnce(new Error('It may be asking'));
		await expect(to.send('hi')).rejects.toThrow('It may be asking');
		expect(useSeatNotice.getState().notice).toBeNull();
		terminalSay.mockResolvedValueOnce({ queued: true });
		await to.send('hi');
		expect(useSeatNotice.getState().notice?.message).toBe(QUEUED_TEXT);
	});

	it('says when no person pressed Send', async () => {
		ptys.set('term-1', { id: 'pty-1', mode: 'ephemeral', exited: false });
		const to = resolveTarget({ kind: 'session', session_id: 'term-1' });
		await to.send('hi', undefined, { byItself: true });
		expect(terminalSay).toHaveBeenCalledWith('pty-1', expect.objectContaining({ person: false }));
	});

	it('writes just the text when there is no context', async () => {
		ptys.set('term-a', { id: 'pty-7', mode: 'ephemeral', exited: false });
		await resolveTarget({ kind: 'session', session_id: 'term-a' }).send('ls');
		expect(terminalSay).toHaveBeenCalledWith(
			'pty-7',
			expect.objectContaining({ text: 'ls', context: null })
		);
	});

	it('says which agent a terminal was opened with', async () => {
		ptys.set('term-c', { id: 'pty-3', mode: 'ephemeral', exited: false });
		terminalTabs.push({
			id: 'term-c',
			spec: { cwd: '/', cmd: ['claude'], wrap: { engine: 'claude' } },
			status: 'running',
		});
		await resolveTarget({ kind: 'session', session_id: 'term-c' }).send('fix the test', ctx);
		expect(terminalSay).toHaveBeenCalledWith(
			'pty-3',
			expect.objectContaining({ text: 'fix the test', launched: 'claude' })
		);
	});

	it('falls back to the session store pty id when the registry has none', async () => {
		terminalTabs.push({
			id: 'term-b',
			ptyId: 'pty-9',
			status: 'running',
			spec: { cwd: '/', cmd: [] },
		});
		const r = resolveTarget({ kind: 'session', session_id: 'term-b' });
		expect(r.kind).toBe('pty');
		await r.send('pwd');
		expect(terminalSay).toHaveBeenCalledWith('pty-9', expect.objectContaining({ text: 'pwd' }));
	});

	it('flattens newlines so the comment can never become a second command', () => {
		expect(contextCommentLine({ selection: 'a\nrm -rf /' })).toBe(
			'# ikenga · selection a rm -rf /'
		);
	});
});

describe('resolveTarget — Chi runtime', () => {
	it("a 'new' target calls chiRun with engine, cwd and the prompt (context appended)", async () => {
		const r = resolveTarget({ kind: 'new', engine_id: 'codex' });
		expect(r.kind).toBe('chi-run');
		await r.send('summarise the diff', ctx);
		expect(chiRun).toHaveBeenCalledWith({
			engineId: 'codex',
			prompt: 'summarise the diff\n\nContext: project /work/royalti-co; view /files',
			cwd: '/work/royalti-co',
			persistent: false,
		});
		expect(terminalSay).not.toHaveBeenCalled();
	});

	it("a 'new' target with engine_id null uses defaultEngineId at send time", async () => {
		await resolveTarget({ kind: 'new', engine_id: null }).send('hi');
		expect(chiRun).toHaveBeenCalledWith(
			expect.objectContaining({ engineId: 'claude-code', prompt: 'hi', persistent: false })
		);
	});

	it("a 'persistent' target starts a persistent run", async () => {
		await resolveTarget({ kind: 'persistent', engine_id: null }).send('watch the build');
		expect(chiRun).toHaveBeenCalledWith(
			expect.objectContaining({ engineId: 'claude-code', persistent: true })
		);
	});

	it('a headless session (no live PTY) calls chiResume with the run id', async () => {
		const r = resolveTarget({ kind: 'session', session_id: 'run-9' });
		expect(r.kind).toBe('chi-resume');
		await r.send('and now the tests', ctx);
		expect(chiResume).toHaveBeenCalledWith(
			'run-9',
			'and now the tests\n\nContext: project /work/royalti-co; view /files'
		);
		expect(terminalSay).not.toHaveBeenCalled();
	});

	it('an exited PTY no longer counts as live', async () => {
		ptys.set('term-x', { id: 'pty-1', mode: 'ephemeral', exited: true });
		expect(resolveTarget({ kind: 'session', session_id: 'term-x' }).kind).toBe('chi-resume');
	});

	it('nothing resolves without an engine: disabled with the Ngwa reason', async () => {
		shellState.defaultEngineId = null;
		const r = resolveTarget({ kind: 'new', engine_id: null });
		expect(r.kind).toBe('none');
		expect(r.disabledReason).toBe(NO_ENGINE_REASON);
		await expect(r.send('x')).rejects.toThrow(NO_ENGINE_REASON);
		expect(chiRun).not.toHaveBeenCalled();
	});

	it('send resolves to undefined — there is no response to render (ADR-021)', async () => {
		await expect(
			resolveTarget({ kind: 'new', engine_id: 'x' }).send('go')
		).resolves.toBeUndefined();
	});
});

describe('currentDispatchContext', () => {
	it('carries the active project and the focused view', () => {
		expect(currentDispatchContext()).toEqual({
			project: '/work/royalti-co',
			focusedView: '/files',
			selection: null,
		});
	});
});

describe('seatWrapOpts (WP-11 role)', () => {
	const models = (args: string[]) => args.flatMap((a, i) => (a === '--model' ? [args[i + 1]] : []));

	it('seats a Claude terminal as a pane on the catalog pane model', () => {
		const wrap = seatWrapOpts({ engine: 'claude', prompt: 'hi', cwd: '/w' });
		expect(wrap.role).toBe('pane');
		expect(models(buildAgentArgs(wrap))).toEqual(['claude-sonnet-5-6']);
	});

	it('honours an explicit plan role', () => {
		const wrap = seatWrapOpts({ engine: 'claude', prompt: null, cwd: '/w', role: 'plan' });
		expect(models(buildAgentArgs(wrap))).toEqual(['claude-opus-5-6']);
	});

	it('adds no model to a non-Claude seat', () => {
		expect(
			models(buildAgentArgs(seatWrapOpts({ engine: 'codex', prompt: null, cwd: '/w' })))
		).toEqual([]);
	});
});
