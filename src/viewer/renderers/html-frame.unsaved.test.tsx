// The page with unsaved text: which address the frame shows, when it loads
// again, and that the host is told when it's no longer needed.

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	n: 0,
	/** token → its text. */
	open: new Map<string, string>(),
	stays: [] as string[],
	refuse: null as string | null,
	watch: null as null | (() => void),
	loads: [] as string[],
	slow: 0,
}));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	isRemoteWebSession: () => true,
	fsRead: async () => ({ bytes: new Uint8Array() }),
	fsWatch: async () => 'w',
	fsUnwatch: async () => {},
	fsListenWatch: async (_: string, cb: () => void) => {
		h.watch = cb;
		return () => {};
	},
	projectList: async () => [{ root_path: '/p' }],
	viewerServe: async () => ({ token: 's', url: '/v/s/' }),
	viewerDraft: async (_r: string, _f: string, what: { text?: string; token?: string }) => {
		if (h.slow) await new Promise((r) => setTimeout(r, h.slow));
		if (h.refuse) throw new Error(h.refuse);
		if (what.token && !h.open.has(what.token)) throw new Error('That preview has ended.');
		const token = what.token ?? `d${++h.n}`;
		if (what.text === undefined) h.stays.push(token);
		else h.open.set(token, what.text);
		return { token, url: `/v/${token}/` };
	},
	viewerStop: async (t: string) => void h.open.delete(t),
}));
vi.mock('@/shell/artifact-studio/comment-card', () => ({ CommentCard: () => null }));

import { HtmlFrame } from './html-frame';

const wait = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const at = (text: string | null) => <HtmlFrame path="/p/a.html" unsaved={{ text }} />;
const frame = () => document.querySelector('iframe') as HTMLIFrameElement;
/** jsdom never says that a frame has loaded. */
const loaded = async () => {
	await wait();
	act(() => void frame().dispatchEvent(new Event('load')));
};
const where = () => new URL(frame().src).pathname;

beforeEach(() => {
	vi.useFakeTimers();
	Object.assign(h, { n: 0, stays: [], refuse: null, watch: null, loads: [], slow: 0 });
	h.open.clear();
	const src = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
	vi.spyOn(HTMLIFrameElement.prototype, 'src', 'set').mockImplementation(function (
		this: HTMLIFrameElement,
		v: string
	) {
		h.loads.push(new URL(v).pathname);
		src?.set?.call(this, v);
	});
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it('shows the text, the next one at the same address, and the saved page again', async () => {
	const r = render(at(null));
	await loaded();
	expect(where()).toBe('/v/s/a.html');
	r.rerender(at('one'));
	await loaded();
	expect(where()).toBe('/v/d1/a.html');
	expect(frame().getAttribute('sandbox')).toBe('allow-scripts');
	r.rerender(at('two'));
	await loaded();
	expect(where()).toBe('/v/d1/a.html');
	expect(h.open.get('d1')).toBe('two');
	expect(h.loads.at(-1)).toBe('/v/d1/a.html');

	// Saved. The host's word of it comes meanwhile, and one load does for both.
	r.rerender(at(null));
	h.loads = [];
	await wait(200);
	h.watch?.();
	await wait(1_000);
	expect(where()).toBe('/v/s/a.html');
	expect(h.loads).toEqual([]);
	expect(h.open.size).toBe(0);
});

it('asks for it to stay while it is open, and stops it when it closes', async () => {
	const r = render(at('one'));
	await wait(65_000);
	expect(h.stays).toEqual(['d1', 'd1']);
	r.unmount();
	await wait(1_000);
	expect(h.open.size).toBe(0);
	await wait(65_000);
	expect(h.stays).toHaveLength(2);
});

const hide = (hidden: boolean) =>
	act(async () => {
		vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
		document.dispatchEvent(new Event('visibilitychange'));
		await vi.advanceTimersByTimeAsync(0);
	});

it('one that ended in the background stays on screen, and is made anew when it is looked at', async () => {
	let now: string | null = null;
	render(<HtmlFrame path="/p/a.html" unsaved={{ text: 'one', now: () => now }} />);
	await wait();
	await hide(true);
	h.open.clear();
	h.loads = [];
	await wait(120_000);
	expect(where()).toBe('/v/d1/a.html');
	expect(h.loads).toEqual([]);

	// Somebody is typing on the page: a reload would take that away.
	await hide(false);
	expect(h.loads).toEqual([]);
	now = 'one, typed on';
	await wait(30_000);
	expect(where()).toBe('/v/d2/a.html');
	expect(h.open.get('d2')).toBe('one, typed on');
});

it('no connection when it is made anew: said, tried again, and the page stays', async () => {
	const r = render(at('one'));
	await wait();
	h.open.clear();
	h.refuse = 'no connection';
	await wait(30_000);
	expect(where()).toBe('/v/d1/a.html');
	expect(r.getByRole('alert').textContent).toContain('no connection');
	h.refuse = null;
	await wait(30_000);
	expect(where()).toBe('/v/d2/a.html');
	expect(r.queryByRole('alert')).toBeNull();
});

it('a slow answer to an older text never replaces a newer one', async () => {
	const r = render(at('one'));
	await wait();
	h.slow = 5_000;
	r.rerender(at('two'));
	await wait(10);
	h.slow = 0;
	r.rerender(at('three'));
	await wait(100);
	await wait(10_000);
	expect(h.open.get('d1')).toBe('three');
	expect(where()).toBe('/v/d1/a.html');
});

it('a refusal is said, over the page that was there', async () => {
	h.refuse = 'This page is over 10 MB, so it can’t be previewed before it is saved.';
	const r = render(at('one'));
	await wait();
	expect(where()).toBe('/v/s/a.html');
	expect(r.getByRole('alert').textContent).toContain('over 10 MB');
	h.refuse = null;
	r.rerender(at('two'));
	await wait();
	expect(where()).toBe('/v/d1/a.html');
	expect(r.queryByRole('alert')).toBeNull();
});

it('another page’s unsaved text is never shown for this one', async () => {
	const r = render(at('one'));
	await wait();
	r.rerender(<HtmlFrame path="/p/b.html" unsaved={{ text: null }} />);
	await wait();
	expect(where()).toBe('/v/s/b.html');
	await wait(1_000);
	expect(where()).toBe('/v/s/b.html');
	expect(h.open.size).toBe(0);
});

it('a style the page uses changed: it loads again with the unsaved text', async () => {
	render(at('one'));
	await loaded();
	h.loads = [];
	h.watch?.();
	await wait(200);
	expect(h.loads).toEqual(['/v/d1/a.html']);
	expect(h.open.get('d1')).toBe('one');
});

it('a new address while the frame is loading gets a new frame; one that has loaded is kept', async () => {
	const r = render(at(null));
	await wait();
	const first = frame();
	act(() => void first.dispatchEvent(new Event('load')));
	r.rerender(at('one'));
	await wait();
	expect(frame()).toBe(first);
	// Not loaded yet.
	r.rerender(at('two'));
	await wait();
	expect(frame()).not.toBe(first);
	expect(where()).toBe('/v/d1/a.html');
});

it('opened with unsaved text, the saved page isn’t shown first', async () => {
	h.slow = 1_000;
	render(at('one'));
	await wait(500);
	expect(frame()).toBeNull();
	await wait(1_000);
	expect(where()).toBe('/v/d1/a.html');
});
