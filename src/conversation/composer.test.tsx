import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./session-files', () => ({
	uploadAttachment: vi.fn(),
	removeAttachment: vi.fn(async () => {}),
}));
vi.mock('@/lib/tauri-cmd', async (original) => ({
	...(await original<typeof import('@/lib/tauri-cmd')>()),
	fsSearch: vi.fn(),
	detectAgents: vi.fn(async () => []),
}));

import { fsSearch } from '@/lib/tauri-cmd';
import type { SessionRow } from '@/lib/transport/chat-client';
import { Composer } from './composer';
import type { SessionActions, SessionView, Turn } from './contract';
import { clearDraft, getDraft, mentionInDraft } from './drafts';
import type { SessionFile } from './files';
import { rankFiles } from './message-box';
import { removeAttachment, uploadAttachment } from './session-files';
import { ShowSpending } from './spending';

const upload = vi.mocked(uploadAttachment);
const row = (over: Partial<SessionRow> = {}): SessionRow => ({
	id: 's1',
	engine_id: 'claude-code',
	title: 'Fix login',
	cwd: '/work/app',
	project_id: null,
	model: null,
	mode: 'default',
	state: 'idle',
	error: null,
	started_at: null,
	last_seen_at: null,
	archived_at: null,
	...over,
});
const actions = () =>
	({
		send: vi.fn(),
		unqueue: vi.fn(),
		releaseQueue: vi.fn(),
		stop: vi.fn(),
		prepare: vi.fn(),
		setModel: vi.fn(),
		setEffort: vi.fn(),
		switchEngine: vi.fn(),
		setMode: vi.fn(),
		archive: vi.fn(async () => {}),
	}) as unknown as SessionActions;
const view = (over: Partial<SessionView> = {}): SessionView => ({
	session: row(),
	state: 'idle',
	turnStartedAt: null,
	terminal: null,
	turns: [],
	queue: [],
	held: null,
	capabilities: {
		approvals: true,
		always_allow: false,
		questions: true,
		streaming: true,
		set_model: true,
		modes: ['plan', 'default', 'auto'],
		images: true,
		history: false,
		open_in_terminal: false,
	},
	can: { send: true, set_mode: true, reason: null },
	problem: null,
	hasEarlier: false,
	loadEarlier: async () => {},
	sending: [],
	refused: null,
	actions: actions(),
	...over,
});
const show = (v: SessionView, touch = false) => {
	const wrap = (x: SessionView) => (
		<section>
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: as the message list has */}
			<div role="log" tabIndex={0} />
			<Composer view={x} touch={touch} />
		</section>
	);
	const r = render(wrap(v));
	return (next: SessionView) => r.rerender(wrap(next));
};
const box = () => screen.getByRole('combobox') as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const enter = (over = {}) => fireEvent.keyDown(box(), { key: 'Enter', ...over });
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const off = (el: Element) => el.getAttribute('aria-disabled') === 'true';
const file = (name: string, size = 10, type = 'text/plain') => {
	const f = new File(['x'], name, { type });
	Object.defineProperty(f, 'size', { value: size });
	return f;
};
const choose = (...files: File[]) =>
	fireEvent.change(document.querySelector('[data-attach="any"]')!, { target: { files } });
const done = (f: File): SessionFile => ({
	attachmentId: `id-${f.name}`,
	path: `/data/${f.name}`,
	name: f.name,
	mime: f.type,
	size: f.size,
});

beforeEach(() => {
	upload.mockReset();
	upload.mockImplementation(async (_s, f) => done(f));
	vi.mocked(removeAttachment).mockClear();
});
afterEach(() => {
	cleanup();
	clearDraft('s1');
	localStorage.clear();
});

describe('Remote Control', () => {
	const on = (state: 'on' | 'waiting', over: Partial<SessionView> = {}) =>
		view({
			reach: { remote_control: { state, url: 'https://claude.ai/code/s1' }, chrome: false },
			...over,
		});

	it('stays in sight while it is on, with the way there and the way out', () => {
		const v = on('on');
		show(v);
		expect(button(/Open claude\.ai/)).toBeTruthy();
		fireEvent.click(button('Turn off'));
		expect(v.actions.send).toHaveBeenCalledWith('/remote-control', []);
	});

	it('leads nowhere while Claude is not running, and is not for who may not approve', () => {
		show(on('waiting', { can: { send: true, set_mode: false, reason: null } }));
		expect(screen.getByText(/connects again with your next message/)).toBeTruthy();
		expect(screen.queryByRole('button', { name: /Open claude\.ai/ })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Turn off' })).toBeNull();
	});
});

describe('getting ready', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it('is asked for once it can be seen, and again when somebody writes after a break', () => {
		vi.useFakeTimers();
		let see: (seen: boolean) => void = () => {};
		vi.stubGlobal(
			'IntersectionObserver',
			class {
				constructor(tell: (e: { isIntersecting: boolean }[]) => void) {
					see = (isIntersecting) => tell([{ isIntersecting }]);
				}
				observe() {}
				disconnect() {}
			}
		);
		const v = view();
		show(v);
		see(false);
		expect(v.actions.prepare).not.toHaveBeenCalled();
		see(true);
		type('h');
		type('he');
		expect(v.actions.prepare).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(11 * 60_000);
		expect(v.actions.prepare).toHaveBeenCalledTimes(1);
		type('hel');
		type('hell');
		expect(v.actions.prepare).toHaveBeenCalledTimes(2);
	});

	it.each<[string, Partial<SessionView>]>([
		['read only', { can: { send: false, set_mode: false, reason: 'view_only' } }],
		['archived', { session: row({ archived_at: 1 }) }],
		['in a terminal', { state: 'in_terminal' }],
		['still opening', { session: null, can: null }],
		['working', { state: 'running' }],
	])('is not asked for where nothing can be sent, or it runs: %s', (_, over) => {
		const v = view(over);
		show(v);
		expect(v.actions.prepare).not.toHaveBeenCalled();
	});
});

describe('sending', () => {
	it('Enter sends on a computer, with Shift or on a phone it is a new line', () => {
		const v = view();
		const again = show(v);
		type('  hello ');
		enter({ shiftKey: true });
		enter({ isComposing: true });
		expect(v.actions.send).not.toHaveBeenCalled();
		enter();
		expect(v.actions.send).toHaveBeenCalledWith('hello', []);
		expect(box().value).toBe('');
		again(v);
		cleanup();
		show(v, true);
		type('phone');
		enter();
		expect(v.actions.send).toHaveBeenCalledTimes(1);
		fireEvent.click(button('Send'));
		expect(v.actions.send).toHaveBeenLastCalledWith('phone', []);
	});

	it('queues while a turn runs, also with a request open, and stops once', () => {
		const v = view({ state: 'needs_you', turnStartedAt: 5 });
		show(v);
		type('next');
		enter();
		expect(v.actions.send).toHaveBeenCalledWith('next', []);
		expect(button('Queue')).toBeTruthy();
		fireEvent.click(button('Stop'));
		expect(v.actions.stop).toHaveBeenCalledTimes(1);
		expect(off(button('Stop'))).toBe(true);
	});

	it('offline it stays a draft, and coming back does not send it', () => {
		const v = view({ problem: { kind: 'offline' } });
		const again = show(v);
		type('later');
		enter();
		again(view({ actions: v.actions }));
		expect(v.actions.send).not.toHaveBeenCalled();
		expect(box().value).toBe('later');
		expect(localStorage.getItem('ikenga.conversation-draft.s1')).toContain('later');
		expect(off(button('Send'))).toBe(false);
	});

	it('puts back what the server refused, once, before anything written since', () => {
		const v = view();
		const again = show(v);
		type('too much');
		enter();
		again({ ...v, sending: [{ clientId: 'c1', text: 'too much' }] });
		type('and more');
		const refused = { code: 'queue_full', message: 'Too many messages are waiting.' };
		again({ ...v, refused });
		expect(box().value).toBe('too much\n\nand more');
		expect(screen.getByRole('alert').textContent).toBe('Too many messages are waiting.');
		again({ ...v, refused: { ...refused } });
		expect(box().value).toBe('too much\n\nand more');
	});

	it('does not put back a message that ran, whatever is refused later', () => {
		const v = view();
		const again = show(v);
		type('go');
		enter();
		again({ ...v, sending: [{ clientId: 'c1', text: 'go' }] });
		const turn = { id: 't', prompt: { text: 'go', clientId: 'c1' }, items: [] } as unknown as Turn;
		again({ ...v, turns: [turn], refused: { code: 'x', message: 'No such model.' } });
		expect(box().value).toBe('');
	});

	it('gives the main button to an open request this person can answer', () => {
		const ask = { id: 'r', resolved: null };
		const turns = [{ id: 't', prompt: null, items: [{ type: 'ask', key: 'k', ask }] }];
		const v = view({ state: 'needs_you', turns: turns as unknown as Turn[] });
		const again = show(v);
		expect(button('Queue').className).not.toContain('main');
		again({ ...v, can: { send: true, set_mode: false, reason: null } });
		expect(button('Queue').className).toContain('main');
	});

	it('Escape goes to the messages and keeps the draft', () => {
		show(view());
		type('half');
		fireEvent.keyDown(box(), { key: 'Escape' });
		expect(document.activeElement).toBe(screen.getByRole('log'));
		expect(box().value).toBe('half');
	});
});

describe('who can write', () => {
	it.each([
		[{ can: { send: false, set_mode: false, reason: 'view_only' as const } }, 'set to Watch'],
		[{ can: { send: false, set_mode: false, reason: 'share_read_only' as const } }, 'shared'],
		[{ state: 'in_terminal' as const }, 'in a terminal'],
		[{ problem: { kind: 'gone' as const } }, 'no longer here'],
	])('says why there is no composer', (over, words) => {
		show(view(over));
		expect(screen.queryByRole('combobox')).toBeNull();
		expect(screen.getByRole('note').textContent).toContain(words);
	});

	it('says a paused one goes on with the next message, and guesses no reason', () => {
		// Idle, making room, the app closed: the state doesn't say which.
		show(view({ state: 'parked' }));
		expect(screen.getByText('Claude is paused. Your next message starts it again.')).toBeTruthy();
	});

	it('an archived one can be brought back', () => {
		const v = view({ session: row({ archived_at: 1 }) });
		show(v);
		fireEvent.click(button('Bring it back'));
		expect(v.actions.archive).toHaveBeenCalledWith(false);
	});

	it('offers only what the engine reports, and says why a mode is closed', async () => {
		const v = view({ can: { send: true, set_mode: false, reason: null } });
		const again = show(v);
		fireEvent.keyDown(button(/Model Sonnet/), { key: 'Enter' });
		const auto = await screen.findByRole('menuitemradio', { name: /Accept edits/ });
		expect(auto.textContent).toContain('permission to approve');
		fireEvent.click(auto);
		expect(v.actions.setMode).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole('menuitemradio', { name: /Opus/ }));
		expect(v.actions.setModel).toHaveBeenCalledWith(expect.stringContaining('opus'));
		again({ ...v, capabilities: { ...v.capabilities!, set_model: false, modes: [] } });
		await waitFor(() => expect(screen.queryByRole('button', { name: /Model/ })).toBeNull());
	});

	it('sets the effort, for an engine that can be told', async () => {
		const v = view({ session: row({ effort: 'high' }) });
		v.capabilities = { ...v.capabilities!, efforts: ['low', 'high'] };
		const again = show(v);
		fireEvent.keyDown(button(/effort High/), { key: 'Enter' });
		fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Low' }));
		expect(v.actions.setEffort).toHaveBeenLastCalledWith('low');
		fireEvent.keyDown(button(/effort High/), { key: 'Enter' });
		fireEvent.click(await screen.findByRole('menuitemradio', { name: /^Default/ }));
		expect(v.actions.setEffort).toHaveBeenLastCalledWith(null);
		// OpenCode, or a server from before this.
		again({ ...v, capabilities: { ...v.capabilities, efforts: undefined } });
		fireEvent.keyDown(button(/Model Sonnet/), { key: 'Enter' });
		await screen.findByRole('menuitemradio', { name: /Opus/ });
		expect(screen.queryByText('Effort')).toBeNull();
	});

	it('offers another engine between turns, and says so while one runs', async () => {
		const v = view({ state: 'running' });
		const again = show(v);
		fireEvent.keyDown(button(/Model Sonnet/), { key: 'Enter' });
		const codex = await screen.findByRole('menuitem', { name: /Codex/ });
		expect(codex.textContent).toContain('Once Claude has finished, or when you stop it.');
		again(view());
		await waitFor(() => expect(codex.textContent).toContain('Not installed'));
	});
});

describe('skipping all permissions', () => {
	const modes = ['plan', 'default', 'auto', 'autoReview', 'bypassPermissions'];
	const v = (can: SessionView['can'], mode = 'default') => {
		const it = view({ can, session: row({ mode }) });
		return { ...it, capabilities: { ...it.capabilities!, modes } };
	};
	const may = { send: true, set_mode: true, skip_everything: true, reason: null };
	const open = async () => {
		fireEvent.keyDown(button(/mode Ask first/), { key: 'Enter' });
		return screen.findByRole('menuitemradio', { name: /Skip all permissions/ });
	};

	it('is turned on only after it is confirmed', async () => {
		const s = v(may);
		show(s);
		fireEvent.click(await open());
		const sure = await screen.findByRole('dialog', { name: 'Skip all permissions?' });
		expect(s.actions.setMode).not.toHaveBeenCalled();
		const yes = within(sure).getByRole('button', { name: 'Skip all permissions' });
		// Nothing but a person's own press gets this far (`lib/person-only`).
		expect(yes.hasAttribute('data-person-only')).toBe(true);
		fireEvent.click(yes);
		expect(s.actions.setMode).toHaveBeenCalledWith('bypassPermissions');
	});

	it('can’t be turned on from a linked phone, and Auto can', async () => {
		const s = v({ ...may, skip_everything: false });
		show(s);
		const skip = await open();
		expect(skip.textContent).toContain('Only on the computer');
		fireEvent.click(skip);
		expect(screen.queryByRole('dialog')).toBeNull();
		fireEvent.click(screen.getByRole('menuitemradio', { name: /^Auto/ }));
		expect(s.actions.setMode).toHaveBeenCalledWith('autoReview');
	});

	it('is said for as long as it is on, and any device that may answer ends it', () => {
		const s = v({ ...may, skip_everything: false }, 'bypassPermissions');
		const again = show(s);
		expect(screen.getByText(/runs everything here without asking/)).toBeTruthy();
		fireEvent.click(button('Ask first again'));
		expect(s.actions.setMode).toHaveBeenCalledWith('default');
		again({ ...s, can: { send: true, set_mode: false, reason: null } });
		expect(screen.getByText(/runs everything here without asking/)).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'Ask first again' })).toBeNull();
	});
});

describe('the queue', () => {
	const queue = [
		{ client_id: 'a', text: 'first' },
		{ client_id: 'b', text: 'second' },
	];
	it('says why it is held, and runs on Send now', () => {
		const v = view({ queue, held: 'cancelled' });
		show(v);
		expect(screen.getByText('Held because you stopped')).toBeTruthy();
		fireEvent.click(button('Send now'));
		expect(v.actions.releaseQueue).toHaveBeenCalled();
	});
	it('says that a limit holds it, and leads to Spending', () => {
		const seeSpending = vi.fn();
		const refused = { code: 'spending_limit', message: 'This agent reached its limit.' };
		const v = view({ queue, held: 'spending_limit', refused });
		render(
			<ShowSpending value={seeSpending}>
				<Composer view={v} touch={false} />
			</ShowSpending>
		);
		expect(screen.getByText('Held by a spending limit')).toBeTruthy();
		expect(screen.getByRole('alert').textContent).toContain('This agent reached its limit.');
		fireEvent.click(button('See spending'));
		expect(seeSpending).toHaveBeenCalledTimes(1);
	});
	it('says only the words where there is no Spending page', () => {
		const refused = { code: 'spending_limit', message: 'This agent reached its limit.' };
		show(view({ refused }));
		expect(screen.getByText('This agent reached its limit.')).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'See spending' })).toBeNull();
	});
	it('names the files a message carries', () => {
		const attachments = ['a.png', 'b.pdf'].map((name) => ({ id: name, name, mime: '', size: 1 }));
		const files = [
			{ client_id: 'a', text: 'look', attachments },
			{ client_id: 'b', text: '', attachments: attachments.slice(0, 1) },
		];
		show(view({ queue: files }));
		const items = screen.getAllByRole('listitem').map((li) => li.textContent);
		expect(items).toEqual(['Queued: look, with a.png, b.pdf', 'Queued: a.png']);
		expect(button('Remove queued message: look, a.png, b.pdf')).toBeTruthy();
	});
	it('removes one and moves focus to its neighbour, then to the box', () => {
		const v = view({ queue });
		const again = show(v);
		fireEvent.click(button(/Remove queued message: second/));
		expect(v.actions.unqueue).toHaveBeenCalledWith('b');
		again({ ...v, queue: queue.slice(0, 1) });
		expect(document.activeElement).toBe(button(/message: first/));
		fireEvent.click(button(/message: first/));
		again({ ...v, queue: [] });
		expect(document.activeElement).toBe(box());
	});
});

describe('attachments', () => {
	it('sending waits for uploads, then carries them', async () => {
		let finish = (_: SessionFile) => {};
		upload.mockImplementation(
			(_s, _f, opts) =>
				new Promise((resolve) => {
					opts?.onProgress?.(0.5);
					finish = resolve;
				})
		);
		const v = view();
		show(v);
		const f = file('a.txt');
		choose(f);
		expect(screen.getByRole('progressbar').getAttribute('value')).toBe('0.5');
		type('look');
		enter();
		expect(v.actions.send).not.toHaveBeenCalled();
		await act(async () => finish(done(f)));
		enter();
		expect(v.actions.send).toHaveBeenCalledWith('look', [done(f)]);
		expect(getDraft('s1').files).toEqual([]);
	});

	it('refuses what is too big, too many or fails, and leaves it out', async () => {
		upload.mockImplementation(async (_s, f) => {
			if (f.name === 'bad') throw new Error('This photo can’t be converted.');
			return done(f);
		});
		const v = view();
		show(v);
		await act(async () => {
			choose(
				file('big', 26 * 1024 * 1024),
				file('bad'),
				...Array.from({ length: 10 }, (_, i) => file(`f${i}`))
			);
		});
		expect(screen.getByText(/Over 25 MB/)).toBeTruthy();
		expect(screen.getByText(/Only 10 files/)).toBeTruthy();
		expect(screen.getByText('This photo can’t be converted.')).toBeTruthy();
		enter();
		const sent = vi.mocked(v.actions.send).mock.calls[0][1].map((f) => f.name);
		expect(sent).toEqual(['f0', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8']);
	});

	it('removing one stops its upload, or takes it back from the server', async () => {
		let signal: AbortSignal | undefined;
		upload.mockImplementationOnce((_s, _f, opts) => {
			signal = opts?.signal;
			return new Promise(() => {});
		});
		show(view());
		choose(file('slow'));
		fireEvent.click(button('Remove slow'));
		expect(signal?.aborted).toBe(true);
		await act(async () => choose(file('quick')));
		fireEvent.click(button('Remove quick'));
		expect(removeAttachment).toHaveBeenCalledWith('s1', 'id-quick');
	});

	it('pastes and drops files, but text copied from Office stays text', async () => {
		show(view());
		const pic = file('p.png', 5, 'image/webp-x');
		const clipboard = (text: string) => ({ clipboardData: { files: [pic], getData: () => text } });
		fireEvent.paste(box(), clipboard('a table'));
		expect(upload).not.toHaveBeenCalled();
		await act(async () => void fireEvent.paste(box(), clipboard('')));
		const items = [{ kind: 'file', getAsFile: () => file('d.txt') }];
		const dataTransfer = { types: ['Files'], items };
		fireEvent.dragOver(screen.getByRole('log'), { dataTransfer });
		expect(screen.getByText('Drop to attach')).toBeTruthy();
		await act(async () => void fireEvent.drop(screen.getByRole('log'), { dataTransfer }));
		expect(upload.mock.calls.map((c) => c[1].name)).toEqual(['p.png', 'd.txt']);
	});
});

describe('/ commands', () => {
	const commands = [
		{ name: 'compact', description: 'Free up context', hint: '<instructions>' },
		{ name: 'usage', description: 'Show usage', aliases: ['cost'] },
		{ name: 'my-context', description: 'Mine' },
		{ name: 'chrome', description: 'Use your browser' },
	];
	const names = () =>
		screen.queryAllByRole('option').map((o) => o.querySelector('.name')?.textContent);

	it('lists them all, then finds by name, other name and part', () => {
		show(view({ commands }));
		type('/');
		expect(names()).toEqual(['/compact <instructions>', '/usage', '/my-context', '/chrome']);
		type('/co');
		expect(names()).toEqual(['/compact <instructions>', '/usage', '/my-context']);
		type('/nothing');
		expect(names()).toEqual([]);
		type('/etc/hosts');
		expect(names()).toEqual([]);
		type('look at /co');
		expect(names()).toEqual([]);
	});

	it('writes out the chosen one, and Enter then sends it', () => {
		const v = view({ commands });
		show(v);
		type('/us');
		enter();
		expect(box().value).toBe('/usage ');
		expect(v.actions.send).not.toHaveBeenCalled();
		enter();
		expect(v.actions.send).toHaveBeenCalledWith('/usage', []);
	});

	it('sends one that was typed whole', () => {
		const v = view({ commands });
		show(v);
		type('/compact');
		enter();
		expect(v.actions.send).toHaveBeenCalledWith('/compact', []);
	});

	it('leaves out what this device may not turn on', () => {
		show(view({ commands, can: { send: true, set_mode: false, reason: null } }));
		type('/ch');
		expect(names()).toEqual([]);
	});
});

describe('@ files', () => {
	it('finds, moves, picks, and Enter does not send', async () => {
		vi.mocked(fsSearch).mockResolvedValue({
			matches: ['/work/app/src/my auth.ts', '/work/app/src/auth.ts'],
			truncated: false,
		});
		const v = view();
		show(v);
		act(() => box().focus());
		type('see @auth');
		expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual([
			'src/auth.ts',
			'src/my auth.ts',
		]);
		fireEvent.keyDown(box(), { key: 'ArrowDown' });
		enter();
		expect(box().value).toBe('see @"src/my auth.ts" ');
		expect(v.actions.send).not.toHaveBeenCalled();
		expect(screen.queryByRole('listbox')).toBeNull();
	});
	it('ranks names first and stays inside the folder', () => {
		const found = ['/w/app/deep/x-auth.ts', '/w/app/auth/long/auth.ts', '/w/app2/auth.ts'];
		expect(rankFiles(found, '/w/app/', 'auth')).toEqual([
			'/w/app2/auth.ts',
			'auth/long/auth.ts',
			'deep/x-auth.ts',
		]);
		expect(rankFiles(found, '/w/app', 'long/au')).toEqual(['auth/long/auth.ts']);
	});
	it('mention adds a path to the draft', () => {
		show(view());
		type('see');
		act(() => mentionInDraft('s1', 'a.png'));
		expect(box().value).toBe('see @a.png ');
	});
});
