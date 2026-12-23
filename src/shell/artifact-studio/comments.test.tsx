// Making a comment and sending it. The rule under test: a line is only typed
// into a session that is running Claude and isn't asking you something, and a
// comment that wasn't sent is still there, saying so.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	comments: [] as Record<string, unknown>[],
	running: {} as Record<string, { name: string }>,
	needs: { rows: [] as unknown[], state: 'ready' },
	route: vi.fn(),
	copied: vi.fn(),
	setting: null as string | null,
	readFails: false,
	saveFails: false,
	mayNotSend: null as string | null,
}));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	commentList: async () => {
		if (h.readFails) throw new Error('database is locked');
		return h.comments.map((c) => ({ ...c }));
	},
	commentGet: async (id: number) => {
		if (h.readFails) throw new Error('database is locked');
		const found = h.comments.find((c) => c.id === id);
		if (!found) throw new Error(`comment ${id} not found`);
		return { ...found };
	},
	commentCreate: async (c: Record<string, unknown>) => {
		if (h.saveFails) throw new Error('disk is full');
		const made = {
			sink: null,
			status: 'open',
			createdAt: Date.now(),
			...c,
			id: h.comments.length + 1,
		};
		h.comments.push(made);
		return made;
	},
	commentSetStatus: async (id: number, status: string) => {
		Object.assign(h.comments.find((c) => c.id === id) ?? {}, { status });
	},
	commentRoute: h.route,
	pinScreenshotWrite: async () => '/shot.png',
	ptyForegroundSnapshot: async () => h.running,
	settingsGet: async () => h.setting,
	settingsSet: async (_: string, v: string) => {
		h.setting = v;
	},
}));
vi.mock('@/lib/transport', async (orig) => ({
	...(await orig<typeof import('@/lib/transport')>()),
	writeClipboardText: h.copied,
}));
vi.mock('@/lib/queries/needs-you', async (orig) => ({
	...(await orig<typeof import('@/lib/queries/needs-you')>()),
	useNeedsYou: () => ({ ...h.needs, count: h.needs.rows.length, error: null, refetch: () => {} }),
}));
vi.mock('@/lib/keymap/dispatcher', () => ({ useCommands: () => {} }));
vi.mock('@/shell/automations/use-access', () => ({
	useMayNot: () => (cmd: string) => (cmd === 'comment_route' ? h.mayNotSend : null),
}));
vi.mock('./studio-terminal', () => ({ StudioTerminal: () => null }));

import type { Comment } from '@/lib/tauri-cmd';
import { useToastStore } from '@/lib/toast';
import { useTerminalStore } from '@/terminal/session-store';
import { CommentCard } from './comment-card';
import { useComments } from './comments';
import { HeldComments, holdComment, letGo, resetHeldForTests } from './held-comments';
import { useSendTo } from './send-to';
import { SessionTab } from './session-tab';

const PATH = '/p/a.html';
const PICK = {
	selector: 'h1',
	positionX: 0.1,
	positionY: 0.2,
	screenshotBase64: 'AAAA',
	screenshotWidth: 1,
	screenshotHeight: 1,
	elementLabel: 'h1 — 9 Missing',
};
const user = userEvent.setup();
const said = () => useToastStore.getState().queue.map((t) => t.label);
const asks = (terminal: string) => ({
	id: 5,
	kind: 'permission',
	createdAt: 1,
	updatedAt: 1,
	count: 1,
	title: 'asks',
	body: 'rm',
	action: { terminalId: terminal, sessionId: terminal },
});

function Studio() {
	const comments = useComments(PATH);
	const sending = useSendTo(PATH, 'p1');
	return (
		<SessionTab
			path={PATH}
			paneId="p1"
			comments={comments}
			sending={sending}
			picked={null}
			missing={[]}
			onPick={() => {}}
		/>
	);
}
let client: QueryClient;
const show = (what: React.ReactNode) => {
	client = new QueryClient();
	return render(app(what));
};
/** With the app's one sender, whatever is open. */
const app = (what: React.ReactNode) => (
	<QueryClientProvider client={client}>
		{what}
		<HeldComments />
	</QueryClientProvider>
);
const comment = async (text: string) => {
	const box = await screen.findByLabelText('Comment on the whole page');
	await user.type(box, text);
	await user.click(within(box.closest('form') as HTMLElement).getByText(/^(Send|Copy|Save)$/));
};

beforeEach(() => {
	localStorage.clear();
	resetHeldForTests();
	Object.assign(h, {
		comments: [],
		running: { pty1: { name: 'claude' } },
		needs: { rows: [], state: 'ready' },
		setting: null,
		readFails: false,
		saveFails: false,
		mayNotSend: null,
	});
	h.copied.mockReset().mockResolvedValue(undefined);
	h.route.mockReset().mockImplementation(async ({ id, overrideSink, preferredPtyId }) => {
		Object.assign(h.comments.find((c) => c.id === id) ?? {}, { sink: overrideSink });
		return {
			sink: overrideSink,
			ptyId: preferredPtyId ?? null,
			clipboardText: overrideSink === 'clipboard' ? 'do it' : null,
		};
	});
	useToastStore.setState({ queue: [] });
	useTerminalStore.setState({
		tabs: [
			{
				id: 't1',
				ptyId: 'pty1',
				title: 'claude',
				status: 'running',
				spec: { cwd: '/p', cmd: ['claude'] },
				owner: { kind: 'sidepane' },
				createdAt: 1,
			},
		] as never,
		activeId: 't1',
	});
});
afterEach(cleanup);

it('goes to the session that is named, and says so', async () => {
	show(<Studio />);
	expect(await screen.findByLabelText(/^Send to: Session/)).toBeTruthy();
	await comment('Bigger');
	await waitFor(() => expect(said()[0]).toMatch(/^Sent to Session/));
	expect(h.route).toHaveBeenCalledWith({
		id: 1,
		overrideSink: 'terminal',
		preferredPtyId: 'pty1',
	});
	expect(await screen.findByText('Sent to a session.')).toBeTruthy();
});

it('waits while that session asks you something, and goes once it doesn’t', async () => {
	h.needs = { rows: [asks('t1')], state: 'ready' };
	const { rerender } = show(<Studio />);
	await screen.findByLabelText(/^Send to: Session/);
	await comment('Bigger');
	expect(await screen.findByText(/^Goes to Session .* once you have answered it\.$/)).toBeTruthy();
	expect(h.route).not.toHaveBeenCalled();

	h.needs = { rows: [], state: 'ready' };
	rerender(app(<Studio />));
	// Not at once: it often asks the next thing right away.
	expect(await screen.findByText(/^Goes to Session .* in a moment\.$/)).toBeTruthy();
	expect(h.route).not.toHaveBeenCalled();
	await waitFor(() => expect(h.route).toHaveBeenCalledTimes(1), { timeout: 4_000 });
	expect(await screen.findByText('Sent to a session.')).toBeTruthy();
}, 10_000);

it('a next request within that moment holds it again, and several go one at a time', async () => {
	h.needs = { rows: [asks('t1')], state: 'ready' };
	const { rerender } = show(<Studio />);
	const again = () => rerender(app(<Studio />));
	await screen.findByLabelText(/^Send to: Session/);
	await comment('One');
	await screen.findByText(/^Goes to Session/);
	await comment('Two');
	await waitFor(() => expect(screen.getAllByText(/^Goes to Session/)).toHaveLength(2));

	h.needs = { rows: [], state: 'ready' };
	again();
	await new Promise((r) => setTimeout(r, 1_000));
	h.needs = { rows: [asks('t1')], state: 'ready' };
	again();
	await new Promise((r) => setTimeout(r, 1_800));
	expect(h.route).not.toHaveBeenCalled();

	h.needs = { rows: [], state: 'ready' };
	again();
	await waitFor(() => expect(h.route).toHaveBeenCalledTimes(1), { timeout: 4_000 });
	const first = Date.now();
	await waitFor(() => expect(h.route).toHaveBeenCalledTimes(2), { timeout: 4_000 });
	expect(Date.now() - first).toBeGreaterThan(1_500);
}, 20_000);

it('a held comment says why it still waits, and can be copied instead', async () => {
	h.needs = { rows: [asks('t1')], state: 'ready' };
	const { rerender } = show(<Studio />);
	await screen.findByLabelText(/^Send to: Session/);
	await comment('Bigger');
	await screen.findByText(/^Goes to Session/);
	h.needs = { rows: [], state: 'failed' };
	rerender(app(<Studio />));
	expect(await screen.findByText(/^Waits: can’t tell whether Session .* is asking/)).toBeTruthy();
	h.copied.mockRejectedValueOnce(new Error('denied'));
	await user.click(screen.getByRole('button', { name: 'Copy instead' }));
	// The clipboard refused: it still waits.
	await waitFor(() => expect(said().join()).toMatch(/Not sent: The clipboard/));
	await user.click(screen.getByRole('button', { name: 'Copy instead' }));
	expect(await screen.findByText('Copied.')).toBeTruthy();
	expect(screen.queryByText(/^Waits/)).toBeNull();
});

it('with what waits for you unknown, it isn’t sent, and says why', async () => {
	h.needs = { rows: [], state: 'failed' };
	show(<Studio />);
	await screen.findByLabelText(/^Send to: Session/);
	await comment('Bigger');
	await waitFor(() => expect(said()[0]).toMatch(/Saved, but not sent\. Couldn’t tell whether/));
	expect(h.route).not.toHaveBeenCalled();
	expect(await screen.findByText('Not sent yet.')).toBeTruthy();
});

it('never types into a session that has stopped running Claude', async () => {
	show(<Studio />);
	await screen.findByLabelText(/^Send to: Session/);
	h.running = { pty1: { name: 'bash' }, pty2: { name: 'claude' } };
	await comment('Bigger');
	await waitFor(() => expect(said()[0]).toMatch(/isn’t running Claude now/));
	expect(h.route).not.toHaveBeenCalled();
	expect(h.comments).toHaveLength(1);
});

it('with no session, it is copied, and a clipboard that refuses isn’t a copy', async () => {
	h.running = {};
	show(<Studio />);
	expect(await screen.findByLabelText('Send to: the clipboard')).toBeTruthy();
	await comment('One');
	await waitFor(() => expect(said()[0]).toMatch(/^Copied\./));
	h.copied.mockRejectedValue(new Error('denied'));
	await comment('Two');
	await waitFor(() => expect(said().join()).toMatch(/Saved, but not sent\. The clipboard/));
});

it('a comment that couldn’t be saved keeps its text, also through a restart', async () => {
	h.saveFails = true;
	show(<Studio />);
	await comment('Do not lose this');
	await waitFor(() => expect(said()[0]).toBe('Not saved: disk is full'));
	cleanup();
	show(<Studio />);
	const box = await screen.findByLabelText<HTMLInputElement>('Comment on the whole page');
	expect(box.value).toBe('Do not lose this');
});

it('comments that couldn’t be read are not "none"', async () => {
	h.readFails = true;
	show(<Studio />);
	expect(await screen.findByText('Couldn’t read the comments')).toBeTruthy();
	expect(screen.queryByText(/None yet/)).toBeNull();
});

it('done can be reopened, and numbers never move', async () => {
	h.comments = ['One', 'Two'].map((text, i) => ({
		id: i + 1,
		text,
		selector: 'p',
		sink: 'clipboard',
		status: i ? 'open' : 'resolved',
		createdAt: Date.now(),
	}));
	show(<Studio />);
	expect(await screen.findByText('1 open, 1 done')).toBeTruthy();
	const rows = screen.getAllByRole('listitem').map((r) => r.textContent);
	expect(rows[0]).toMatch(/^1One.*Done/);
	expect(rows[1]).toMatch(/^2Two/);
});

it('someone who may comment and not send can save one', async () => {
	h.mayNotSend = 'Only the owner can do this.';
	show(<Studio />);
	expect(screen.queryByLabelText(/^Send to/)).toBeNull();
	await comment('Hello');
	await waitFor(() => expect(said()[0]).toBe('Saved for the others here.'));
	expect(h.route).not.toHaveBeenCalled();
});

it('beside the page: names the part, and Escape keeps what was typed', async () => {
	const closed = vi.fn();
	const card = (
		<CommentCard pick={PICK} at={{ x: 5, y: 5 }} path={PATH} paneId="p1" onClose={closed} />
	);
	show(card);
	expect(screen.getByRole('dialog', { name: 'Comment on “9 Missing”' })).toBeTruthy();
	await user.type(screen.getByLabelText('Your comment'), 'Put this first');
	await user.keyboard('{Escape}');
	expect(closed).toHaveBeenCalledWith(false);
	cleanup();
	show(card);
	expect(screen.getByLabelText<HTMLTextAreaElement>('Your comment').value).toBe('Put this first');
	await act(async () => {});
	await user.click(await screen.findByRole('button', { name: 'Send' }));
	await waitFor(() => expect(closed).toHaveBeenCalledWith(true));
	expect(h.comments[0]).toMatchObject({ selector: 'h1', text: 'Put this first' });
	expect(Object.keys(localStorage).filter((k) => k.includes('comment.'))).toEqual([]);
});

const one = (id: number) =>
	({
		openingSessionId: null,
		acknowledgedAt: null,
		...(h.comments.find((c) => c.id === id) ?? { id }),
	}) as unknown as Comment;
const held = (n: number) =>
	Array.from({ length: n }, (_, i) => ({
		id: i + 1,
		text: `Comment ${i + 1}`,
		selector: 'p',
		sink: null,
		openingSessionId: null,
		acknowledgedAt: null,
		status: 'open',
		createdAt: Date.now(),
	}));

it('held from the plain viewer, it is sent with no studio open', async () => {
	h.needs = { rows: [asks('t1')], state: 'ready' };
	const card = <CommentCard pick={PICK} at={{ x: 5, y: 5 }} path={PATH} onClose={() => {}} />;
	const { rerender } = show(card);
	await user.type(screen.getByLabelText('Your comment'), 'Bigger');
	await user.click(await screen.findByRole('button', { name: 'Send' }));
	await waitFor(() => expect(said()[0]).toMatch(/It goes to Session .* once/));
	h.needs = { rows: [], state: 'ready' };
	rerender(app(null));
	await waitFor(() => expect(h.route).toHaveBeenCalledTimes(1), { timeout: 4_000 });
	await waitFor(() => expect(said().at(-1)).toMatch(/^Sent to Session/));
}, 10_000);

it('two studios, and a second window: it is sent once', async () => {
	h.comments = held(1);
	await holdComment(one(1), 't1');
	client = new QueryClient();
	render(app(<Studio />));
	render(app(<Studio />));
	await waitFor(() => expect(h.route).toHaveBeenCalledTimes(1), { timeout: 4_000 });
	await new Promise((r) => setTimeout(r, 1_000));
	expect(h.route).toHaveBeenCalledTimes(1);
	expect(said()).toHaveLength(1);
}, 10_000);

it('done, deleted or sent by hand while it was held: not sent', async () => {
	h.comments = held(3);
	for (const id of [1, 2, 3]) await holdComment(one(id), 't1');
	Object.assign(h.comments[0] as object, { status: 'resolved' });
	Object.assign(h.comments[2] as object, { sink: 'clipboard' });
	h.comments.splice(1, 1);
	show(null);
	const left = () => Object.keys(localStorage).filter((k) => k.includes('comments-held'));
	await waitFor(() => expect(left()).toEqual([]), { timeout: 8_000 });
	expect(h.route).not.toHaveBeenCalled();
	expect(said()).toEqual([]);
}, 12_000);

it('one that couldn’t be looked up stays held', async () => {
	h.comments = held(1);
	h.readFails = true;
	await holdComment(one(1), 't1');
	show(null);
	await new Promise((r) => setTimeout(r, 2_600));
	expect(h.route).not.toHaveBeenCalled();
	expect(await letGo(1, 't1')).toBe(true);
}, 10_000);

it('another window’s changes count, and are not undone', async () => {
	const key = 'ikenga.unsaved.comments-held';
	h.comments = held(2);
	h.needs = { rows: [asks('t1')], state: 'ready' };
	await holdComment(one(1), 't1');
	show(<Studio />);
	expect(await screen.findByText(/^Goes to Session/)).toBeTruthy();
	// It lets the first go and holds the second; this window hasn't heard yet.
	localStorage.setItem(key, JSON.stringify({ 2: 't1' }));
	expect(await letGo(1)).toBe(false);
	await holdComment(one(7), 't9');
	expect(JSON.parse(localStorage.getItem(key) ?? '')).toMatchObject({
		2: { session: 't1' },
		7: { session: 't9' },
	});
	localStorage.removeItem(key);
	act(() => void window.dispatchEvent(new StorageEvent('storage', { key })));
	await waitFor(() => expect(screen.queryByText(/^Goes to Session/)).toBeNull());
});

it('one that fails says which, wherever you are', async () => {
	h.comments = held(1);
	await holdComment(one(1), 't1');
	h.route.mockRejectedValueOnce(new Error('It may be asking'));
	show(null);
	await waitFor(() => expect(said()).toEqual(['Comment “Comment 1” not sent: It may be asking']), {
		timeout: 4_000,
	});
}, 10_000);

it('sent before, or in progress: Send again waits too, and goes once', async () => {
	h.comments = held(2);
	Object.assign(h.comments[0] as object, { sink: 'terminal', openingSessionId: 'pty1' });
	Object.assign(h.comments[1] as object, {
		sink: 'terminal',
		status: 'acknowledged',
		acknowledgedAt: 5,
	});
	h.needs = { rows: [asks('t1')], state: 'ready' };
	function Picked() {
		const comments = useComments(PATH);
		const sending = useSendTo(PATH, 'p1');
		return [1, 2].map((picked) => (
			<SessionTab
				key={picked}
				path={PATH}
				paneId="p1"
				comments={comments}
				sending={sending}
				picked={picked}
				missing={[]}
				onPick={() => {}}
			/>
		));
	}
	const { rerender } = show(<Picked />);
	for (const b of await screen.findAllByRole('button', { name: /^Send again to Session/ })) {
		await user.click(b);
	}
	expect((await screen.findAllByText(/^Goes to Session .* once/)).length).toBe(4);
	expect(h.route).not.toHaveBeenCalled();
	h.needs = { rows: [], state: 'ready' };
	rerender(app(<Picked />));
	await waitFor(() => expect(h.route).toHaveBeenCalledTimes(2), { timeout: 8_000 });
	expect(h.route.mock.calls.map(([c]) => c.id).sort()).toEqual([1, 2]);
	await new Promise((r) => setTimeout(r, 2_500));
	expect(h.route).toHaveBeenCalledTimes(2);
}, 20_000);

it('sent before, held to go again, and started on meanwhile: not sent', async () => {
	h.comments = held(1);
	Object.assign(h.comments[0] as object, { sink: 'terminal' });
	await holdComment(one(1), 't1');
	Object.assign(h.comments[0] as object, { status: 'acknowledged', acknowledgedAt: 9 });
	show(null);
	await waitFor(() => expect(localStorage.length).toBe(0), { timeout: 5_000 });
	expect(h.route).not.toHaveBeenCalled();
}, 10_000);
