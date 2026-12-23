// An exited Claude tab offers to go back to its conversation. "Restart the
// session" used to be the only button, and it dropped the conversation.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/transport/sql-shim', () => ({
	default: {
		load: async () => {
			throw new Error('sql disabled in tests');
		},
	},
}));
vi.mock('@/lib/tauri-cmd', () => ({
	ptyTerminalList: vi.fn().mockResolvedValue([]),
	settingsGet: vi.fn().mockResolvedValue(null),
	fsStat: vi.fn(async () => ({ isDir: true, size: 0, modifiedMs: 0, mime: '' })),
	// Never settles: these tests look at what a click asks for, not at a PTY.
	ptySpawn: vi.fn(() => new Promise(() => {})),
	ptyListen: vi.fn().mockResolvedValue(() => {}),
	ptyKill: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./xterm-host', () => ({ XTermHost: () => <pre>its text</pre> }));

import { fsStat, ptyListen, ptySpawn } from '@/lib/tauri-cmd';
import { useTerminalStore, type TerminalTab } from './session-store';
import { SingleTerminal } from './single-terminal';
import { endedWords, lasted, overOf } from './terminal-over';

function exitedTab(over: Partial<TerminalTab> = {}): void {
	useTerminalStore.setState({
		activeId: 't1',
		tabs: [
			{
				id: 't1',
				title: 'claude',
				spec: { cwd: '/p', cmd: ['claude'], wrap: { engine: 'claude' } },
				claudeSessionId: null,
				lastClaudeSessionId: 'sess-1',
				ptyId: null,
				status: 'exited',
				exitCode: 0,
				createdAt: 1,
				owner: { kind: 'sidepane' },
				...over,
			},
		],
	});
}
const tab = () => useTerminalStore.getState().tabs[0];

beforeEach(() => useTerminalStore.setState({ tabs: [], activeId: null }));
afterEach(cleanup);

describe.each([
	['exited', { status: 'exited' as const }],
	['failed to start', { status: 'error' as const }],
	['lost', { status: 'error' as const, mode: 'persistent' as const }],
	['was stopped by a restart', { status: 'exited' as const, waits: true }],
])('a Claude tab that %s', (_name, over) => {
	it('resumes its conversation from the button', () => {
		exitedTab(over);
		render(<SingleTerminal sessionId="t1" />);
		fireEvent.click(screen.getByRole('button', { name: /^(Resume Claude Code|Try again)$/ }));
		expect(tab()).toMatchObject({ status: 'spawning', claudeSessionId: 'sess-1' });
	});

	it('starts over only from the button that says so', () => {
		exitedTab(over);
		render(<SingleTerminal sessionId="t1" />);
		fireEvent.click(screen.getByRole('button', { name: 'Start fresh' }));
		expect(tab()).toMatchObject({ status: 'spawning', claudeSessionId: null });
	});
});

it('a tab with no conversation keeps the single Restart', () => {
	exitedTab({ spec: { cwd: '/p', cmd: ['bash'] }, lastClaudeSessionId: null });
	render(<SingleTerminal sessionId="t1" />);
	expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Start again']);
});

it('an agent that a restart stopped isn’t started by looking at it', () => {
	exitedTab({ waits: true });
	render(<SingleTerminal sessionId="t1" seatName="scout" />);
	expect(ptySpawn).not.toHaveBeenCalled();
	expect(screen.getByRole('status').textContent).toMatch(/^Ikenga started again today, /);
	expect(screen.getByText(/still knows the conversation/)).toBeTruthy();
	fireEvent.click(screen.getByRole('button', { name: 'Resume @scout' }));
	expect(tab()).toMatchObject({ status: 'spawning', waits: undefined, claudeSessionId: 'sess-1' });
});

it('says what isn’t installed, and where to set it up', () => {
	exitedTab({
		spec: { cwd: '/p', cmd: ['bash'], wrap: { engine: 'codex' } },
		lastClaudeSessionId: null,
		exitCode: 127,
	});
	render(<SingleTerminal sessionId="t1" />);
	expect(screen.getByRole('alert').textContent).toContain('Couldn’t start Codex');
	expect(screen.getByRole('alert').textContent).toContain('codex isn’t installed');
	expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
		'Set up Codex',
		'Try again',
	]);
});

const NONE = 'No such file or directory (os error 2)';

it.each([
	['stat failed: No such file or directory (os error 2)', 'its folder isn’t there', '/gone/shop'],
	['path does not exist: /gone/shop', 'its folder isn’t there', '/gone/shop'],
	// One this may not look at: it is started as ever, and says why it failed.
	['path outside allowlist: /gone/shop', 'Couldn’t start Codex', NONE],
])('folder: %s', async (stat, title, said) => {
	vi.mocked(fsStat).mockRejectedValueOnce(new Error(stat));
	vi.mocked(ptySpawn).mockClear();
	vi.mocked(ptySpawn).mockRejectedValueOnce(new Error(NONE));
	exitedTab({
		spec: { cwd: '/gone/shop', cmd: ['codex'], wrap: { engine: 'codex' } },
		status: 'spawning',
		lastClaudeSessionId: null,
	});
	render(<SingleTerminal sessionId="t1" />);
	const alert = await screen.findByRole('alert');
	expect(alert.textContent).toContain(title);
	expect(alert.textContent).toContain(said);
	expect(alert.textContent).not.toContain('installed');
	// Not in the home folder instead.
	expect(ptySpawn).toHaveBeenCalledTimes(stat.includes('allowlist') ? 1 : 0);
	vi.mocked(ptySpawn)
		.mockReset()
		.mockImplementation(() => new Promise(() => {}));
});

it('a program that isn’t there, in a folder that is', async () => {
	vi.mocked(ptySpawn).mockRejectedValueOnce(new Error(NONE));
	exitedTab({
		spec: { cwd: '/p', cmd: ['codex'], wrap: { engine: 'codex' } },
		status: 'spawning',
		lastClaudeSessionId: null,
	});
	render(<SingleTerminal sessionId="t1" />);
	expect((await screen.findByRole('alert')).textContent).toContain('codex isn’t installed');
});

describe('what is said about one that is over', () => {
	const at = (over: Partial<TerminalTab>) => {
		exitedTab(over);
		return tab() as TerminalTab;
	};
	it.each([
		[{ exitCode: 0 }, false, 'ended'],
		[{ exitCode: 1 }, false, 'ended'],
		// A plain shell whose last command wasn't found did start.
		[{ exitCode: 127, spec: { cwd: '/p', cmd: ['bash'] } }, false, 'ended'],
		[{ exitCode: 127 }, false, 'missing'],
		[{ status: 'error', startError: { why: NONE, folder: 'there' } }, false, 'missing'],
		[{ status: 'error', startError: { why: NONE, folder: 'missing' } }, false, 'folder'],
		// The same words, and it isn't known which of the two they are about.
		[{ status: 'error', startError: { why: NONE, folder: 'unknown' } }, false, 'failed'],
		[
			{ status: 'error', startError: { why: 'too many open files', folder: 'there' } },
			false,
			'failed',
		],
		[{ status: 'error', mode: 'persistent' }, false, 'gone'],
		[{ status: 'error' }, true, 'gone'],
	] as [Partial<TerminalTab>, boolean, string][])('%j', (over, lost, kind) => {
		expect(overOf(at(over), lost)?.kind).toBe(kind);
	});

	it('when, how and for how long, where that is known', () => {
		const noon = new Date(2026, 11, 23, 11, 40).getTime();
		const words = (over: Partial<TerminalTab>) => endedWords(at(over), noon);
		expect(words({ endedAt: noon, startedAt: noon - 41 * 60_000 })).toMatch(
			/^Finished normally today, .*11:40.*, after 41 min\.$/
		);
		expect(words({ exitCode: 2, endedAt: undefined })).toBe('Ended with an error (code 2).');
		expect(words({ exitCode: null, endedAt: undefined })).toBe('Ended.');
		expect([8_000, 60 * 60_000, 125 * 60_000].map(lasted)).toEqual(['8 s', '1 h', '2 h 5 min']);
	});
});

it('keeps the text of one that ended, also after the pane showed something else', async () => {
	let exit: (code: number) => void = () => {};
	vi.mocked(ptySpawn).mockResolvedValueOnce('pty-1' as never);
	vi.mocked(ptyListen).mockImplementationOnce(async (_id, _data, onExit) => {
		exit = onExit as typeof exit;
		return () => {};
	});
	exitedTab({ spec: { cwd: '/p', cmd: ['bash'] }, status: 'spawning', lastClaudeSessionId: null });
	const { unmount } = render(<SingleTerminal sessionId="t1" />);
	await screen.findByText('its text');
	act(() => exit(3));
	expect(screen.getByRole('status').textContent).toMatch(/^Ended with an error \(code 3\) today/);
	unmount();
	render(<SingleTerminal sessionId="t1" />);
	expect(screen.getByText('its text')).toBeTruthy();
	fireEvent.click(screen.getByRole('button', { name: 'Start again' }));
	expect(screen.queryByText('its text')).toBeNull();
	expect(tab()?.status).toBe('spawning');
});
