// The studio never loses what someone typed, and never saves over what someone
// else did. The disk, the watcher and the page's messages are played here;
// e2e/studio.spec.ts does it with the real page script.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	disk: new Map<string, string>(),
	watch: [] as (() => unknown)[],
	full: false,
	save: null as null | (() => void),
	/** The unsaved text each page was asked to show. */
	shown: [] as (string | null)[],
	two: false,
	/** The pages that were asked to show unsaved text. */
	under: new Set<string>(),
}));
const text = (bytes: ArrayLike<number>) => new TextDecoder().decode(Uint8Array.from(bytes));
vi.mock('@/lib/tauri-cmd', async (orig) => {
	const write = async (path: string, value: string) => {
		if (h.full) throw new Error('no space left on device');
		h.disk.set(path, value);
	};
	return {
		...(await orig<typeof import('@/lib/tauri-cmd')>()),
		fsRead: async (path: string) => {
			const s = h.disk.get(path);
			if (s === undefined) throw new Error(`not found: ${path}`);
			return { bytes: Array.from(new TextEncoder().encode(s)), mime: 'text/html' };
		},
		fsWrite: (path: string, bytes: Uint8Array) => write(path, text(bytes)),
		fsWriteText: write,
		fsWatch: async () => 'w',
		fsUnwatch: async () => {},
		fsListenWatch: async (_: string, cb: () => unknown) => {
			h.watch.push(cb);
			return () => {
				h.watch = h.watch.filter((x) => x !== cb);
			};
		},
		commentList: async () => [],
		settingsGet: async () => null,
	};
});
vi.mock('@/lib/keymap/dispatcher', () => ({
	useCommands: (c: Record<string, () => void>) => {
		if (c['studio.loupe-save']) h.save = c['studio.loupe-save'];
	},
}));
vi.mock('@/lib/shell/artifact-grid-recent-artifacts', () => ({
	useRecordRecentArtifact: () => {},
}));
vi.mock('@/shell/artifact-studio/renderers', () => {
	const Component = ({ path, unsaved }: { path: string; unsaved?: { text: string | null } }) => {
		if (unsaved?.text) h.under.add(path);
		h.shown.push(unsaved?.text ?? null);
		return <iframe title={unsaved === undefined || !h.two ? 'page' : 'one of two'} />;
	};
	return { pickRenderer: () => ({ Component }) };
});
vi.mock('@/shell/artifact-studio/version-strip', () => ({
	VersionStrip: () => null,
	useVersions: () => ({ versions: [], known: true, problem: null }),
}));
vi.mock('@/shell/artifact-studio/dom-inspector', () => ({ domInspectorSlot: () => undefined }));
vi.mock('@/shell/artifact-studio/session-tab', () => ({ SessionTab: () => null }));
vi.mock('@/shell/artifact-studio/send-to', () => ({
	useSendTo: () => ({ to: { kind: 'copy' }, sessions: [], linked: null, now: 0 }),
}));
vi.mock('@ikenga/ui-lib', () => ({
	CodeEditor: (p: { value: string; onChange: (v: string) => void; readOnly?: boolean }) => (
		<textarea
			aria-label="code"
			value={p.value}
			readOnly={p.readOnly}
			onChange={(e) => p.onChange(e.target.value)}
		/>
	),
}));

import { wrapChildMessage } from '@/lib/artifact/bridge-messages';
import { useEditingStore } from '@/lib/editing/editing-store';
import { StudioLoupe } from './loupe';

const PATH = '/p/a.html';
/** Valid, with two fields the schema doesn't know. */
const MANIFEST = {
	format: 'ikenga-artifact',
	formatVersion: '0.1',
	id: 'a',
	name: 'A',
	version: '1.0.0',
	dataSources: {},
	fallback: { mode: 'mock', dataTag: 'd' },
	notes: { enabled: true, kind: 'slides' },
	extra: 7,
};
const page = (h1 = 'Old', p = 'Line') =>
	`<!DOCTYPE html>\n<html><head><script type="application/json" id="ikenga-manifest">${JSON.stringify(MANIFEST)}</script></head><body><h1>${h1}</h1><p>${p}</p></body></html>\n`;
const onDisk = () => h.disk.get(PATH) ?? '';

const open = async () => {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<StudioLoupe path={PATH} paneId="p1" />
		</QueryClientProvider>
	);
	await screen.findByTitle('page', {}, { timeout: 15_000 });
	await settle();
};
const agentSaves = (s: string) =>
	act(async () => {
		h.disk.set(PATH, s);
		for (const cb of h.watch) await cb();
	});
const save = () => act(async () => void (await h.save?.()));
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
/** What the page says, as its script would. */
const say = (data: Parameters<typeof wrapChildMessage>[0]) =>
	act(async () => {
		const source = screen.getByTitle<HTMLIFrameElement>('page').contentWindow;
		window.dispatchEvent(new MessageEvent('message', { data: wrapChildMessage(data), source }));
	});
const rect = { top: 0, left: 0, width: 1, height: 1 } as never;
const editText = async (selector: string, originalHtml: string, innerHtml: string) => {
	await say({ kind: 'text-edit-pick', selector, rect, originalHtml });
	await say({ kind: 'text-edit-commit', selector, innerHtml, originalHtml });
	await settle();
};
const textMode = () => fireEvent.click(screen.getByRole('button', { name: 'Edit text' }));
const code = () => {
	fireEvent.click(screen.getByRole('tab', { name: /Code/ }));
	return screen.getByLabelText<HTMLTextAreaElement>('code');
};

beforeEach(() => {
	localStorage.clear();
	h.full = false;
	h.watch = [];
	h.save = null;
	h.shown = [];
	h.two = false;
	h.under.clear();
	h.disk = new Map([[PATH, page()]]);
	useEditingStore.setState({ sessions: {} });
});
afterEach(cleanup);

it('an agent’s save shows, and a later edit is made to it, not to the page as first opened', async () => {
	await open();
	await agentSaves(page('Old', 'The agent’s line'));
	textMode();
	await editText('h1', 'Old', 'Mine');
	await save();
	expect(onDisk()).toContain('<h1>Mine</h1>');
	expect(onDisk()).toContain('The agent’s line');
});

it('a text edit waits for Save', async () => {
	await open();
	textMode();
	await editText('h1', 'Old', 'Mine');
	expect(onDisk()).toBe(page());
	expect(screen.getByLabelText('Unsaved changes')).toBeTruthy();
	await save();
	expect(onDisk()).toContain('<h1>Mine</h1>');
});

it('with unsaved edits, an agent’s save is never written over without asking', async () => {
	await open();
	fireEvent.change(code(), { target: { value: page('Mine') } });
	await agentSaves(page('Theirs'));
	await save();
	expect(onDisk()).toBe(page('Theirs'));
	expect(screen.getByText(/Nothing of yours is lost/)).toBeTruthy();
	expect(code().value).toBe(page('Mine'));
	fireEvent.click(screen.getByText('Overwrite with mine'));
	await waitFor(() => expect(onDisk()).toBe(page('Mine')));
});

it('a change to its details doesn’t write over an agent’s save either', async () => {
	await open();
	await agentSaves(page('Theirs'));
	fireEvent.click(screen.getByRole('tab', { name: 'Details' }));
	fireEvent.click(screen.getByLabelText('Suggest pinning it'));
	await save();
	expect(onDisk()).toContain('"suggested": true');
	expect(onDisk()).toContain('<h1>Theirs</h1>');
});

it('a failed save keeps the edits on screen and can be tried again', async () => {
	await open();
	fireEvent.change(code(), { target: { value: page('Mine') } });
	h.full = true;
	await save();
	expect(screen.getByText(/no space left on device/)).toBeTruthy();
	expect(code().value).toBe(page('Mine'));
	h.full = false;
	fireEvent.click(screen.getByText('Try again'));
	await waitFor(() => expect(onDisk()).toBe(page('Mine')));
});

it('edits are there again after leaving the pane, and after a restart', async () => {
	await open();
	fireEvent.change(code(), { target: { value: page('Mine') } });
	cleanup();
	await open();
	expect(code().value).toBe(page('Mine'));
	cleanup();

	// A restart: only what was stored is left. The agent saved meanwhile.
	const stored = { ...localStorage } as Record<string, string>;
	useEditingStore.setState({ sessions: {} });
	for (const [k, v] of Object.entries(stored)) localStorage.setItem(k, v);
	h.disk.set(PATH, page('Theirs'));
	await open();
	expect(code().value).toBe(page('Mine'));
	expect(screen.getByText(/Nothing of yours is lost/)).toBeTruthy();
	expect(onDisk()).toBe(page('Theirs'));
});

it('a save that landed just as the app closed leaves nothing unsaved', async () => {
	await open();
	fireEvent.change(code(), { target: { value: page('Mine') } });
	cleanup();
	h.disk.set(PATH, page('Mine'));
	await open();
	expect(screen.queryByLabelText('Unsaved changes')).toBeNull();
	expect(screen.queryByText(/Nothing of yours is lost/)).toBeNull();
	await agentSaves(page('Theirs'));
	expect(code().value).toBe(page('Theirs'));
});

it('a file that can’t be edited any more keeps the edits, and they can be let go', async () => {
	await open();
	fireEvent.change(code(), { target: { value: page('Mine') } });
	cleanup();
	h.disk.set(PATH, 'binary\0');
	await open();
	expect(screen.getByText(/Your unsaved edits are kept/)).toBeTruthy();
	cleanup();
	h.disk.set(PATH, page());
	await open();
	expect(code().value).toBe(page('Mine'));
	cleanup();
	h.disk.set(PATH, 'binary\0');
	await open();
	fireEvent.click(screen.getByText('Discard my edits'));
	await settle();
	expect(screen.queryByText(/Your unsaved edits are kept/)).toBeNull();
	expect(Object.keys(localStorage).filter((k) => k.includes('draft.'))).toEqual([]);
});

it('text typed on the page is kept when the pane is left before the edit ends', async () => {
	await open();
	textMode();
	await say({ kind: 'text-edit-pick', selector: 'h1', rect, originalHtml: 'Old' });
	await say({ kind: 'text-edit-change', selector: 'h1', innerHtml: 'Hal', originalHtml: 'Old' });
	await say({ kind: 'text-edit-change', selector: 'h1', innerHtml: 'Half', originalHtml: 'Old' });
	cleanup();
	await open();
	expect(code().value).toContain('<h1>Half</h1>');
});

it('taking an edit back leaves nothing unsaved', async () => {
	await open();
	textMode();
	await say({ kind: 'text-edit-pick', selector: 'h1', rect, originalHtml: 'Old' });
	await say({ kind: 'text-edit-change', selector: 'h1', innerHtml: 'Half', originalHtml: 'Old' });
	expect(screen.getByLabelText('Unsaved changes')).toBeTruthy();
	await say({ kind: 'text-edit-cancel', selector: 'h1' });
	expect(screen.queryByLabelText('Unsaved changes')).toBeNull();
	expect(code().value).toBe(page());
});

it('an edit with no place in the file is said and kept, and never lands elsewhere', async () => {
	await open();
	textMode();
	await editText('#drawn-by-a-script', '3', 'Drawn, then edited');
	await editText('p', 'Filled in by a script', 'Filled, then edited');
	expect(screen.getByText(/“Drawn, then edited”/)).toBeTruthy();
	expect(screen.getByText(/“Filled, then edited”/)).toBeTruthy();
	await save();
	expect(onDisk()).toBe(page());

	cleanup();
	await open();
	expect(screen.getByText(/“Drawn, then edited”/)).toBeTruthy();
	fireEvent.click(screen.getAllByText('Dismiss')[0] as HTMLElement);
	expect(screen.queryByText(/“Drawn, then edited”/)).toBeNull();
	expect(screen.getByText(/“Filled, then edited”/)).toBeTruthy();
});

it('the manifest form keeps fields it doesn’t know', async () => {
	await open();
	fireEvent.click(screen.getByRole('tab', { name: 'Details' }));
	fireEvent.change(screen.getByDisplayValue('A'), { target: { value: 'B' } });
	await save();
	const saved = JSON.parse(/ikenga-manifest">([\s\S]*?)<\/script>/.exec(onDisk())?.[1] ?? '');
	expect(saved).toEqual({ ...MANIFEST, name: 'B' });
	// Passing through the JSON box changes nothing.
	const before = onDisk();
	fireEvent.blur(screen.getByLabelText('Data and permissions, as JSON'));
	expect(screen.queryByLabelText('Unsaved changes')).toBeNull();
	expect(onDisk()).toBe(before);
});

it('a page over 2 MB can be edited here, and one over 10 MB can’t', async () => {
	h.disk.set(PATH, page('Old', 'x'.repeat(3 * 1024 * 1024)));
	await open();
	expect(code().readOnly).toBe(false);
	cleanup();
	h.disk.set(PATH, page('Old', 'x'.repeat(11 * 1024 * 1024)));
	await open();
	expect(code().readOnly).toBe(true);
	expect(screen.getByRole('button', { name: 'Edit text' }).getAttribute('aria-disabled')).toBe(
		'true'
	);
}, 30_000);

const pause = () => act(async () => void (await new Promise((r) => setTimeout(r, 500))));

it('the page shows an edit made under Code, and the file again once it is saved', async () => {
	await open();
	expect(h.shown.at(-1)).toBeNull();
	fireEvent.change(code(), { target: { value: page('Mi') } });
	fireEvent.change(code(), { target: { value: page('Mine') } });
	await pause();
	expect(h.shown.at(-1)).toBe(page('Mine'));
	// Not at every keystroke.
	expect(h.shown).not.toContain(page('Mi'));
	await save();
	await settle();
	expect(h.shown.at(-1)).toBeNull();
});

it('what is typed on the page doesn’t load it again, and goes along with a later edit elsewhere', async () => {
	await open();
	textMode();
	await editText('h1', 'Old', 'Mine');
	await pause();
	expect(h.shown.every((t) => t === null)).toBe(true);
	fireEvent.change(code(), { target: { value: page('Mine', 'And this') } });
	// Typing on the page: what the page shows waits.
	await say({ kind: 'text-edit-pick', selector: 'p', rect, originalHtml: 'Line' });
	await pause();
	expect(h.shown.every((t) => t === null)).toBe(true);
	await say({ kind: 'text-edit-cancel', selector: 'p' });
	await pause();
	expect(h.shown.at(-1)).toBe(page('Mine', 'And this'));
});

it('edits that are brought back are on the page at once', async () => {
	await open();
	fireEvent.change(code(), { target: { value: page('Mine') } });
	await settle();
	cleanup();
	h.shown = [];
	await open();
	expect(screen.getByText('Your unsaved edits are back.')).toBeTruthy();
	expect(h.shown.at(-1)).toBe(page('Mine'));
});

it('both pages: opened from the notice, which stays the place to choose', async () => {
	await open();
	fireEvent.change(code(), { target: { value: page('Mine') } });
	await agentSaves(page('Theirs'));
	h.two = true;
	fireEvent.click(screen.getByRole('button', { name: 'Show both pages' }));
	await settle();
	expect(screen.getByRole('region', { name: 'The saved page' })).toBeTruthy();
	expect(screen.getByRole('region', { name: 'Yours' })).toBeTruthy();
	expect(h.shown.slice(-2)).toEqual([null, page('Mine')]);
	expect(screen.getByText('“Theirs” is “Mine” in yours')).toBeTruthy();
	expect(screen.getByText('Overwrite with mine')).toBeTruthy();
	expect(onDisk()).toBe(page('Theirs'));

	h.two = false;
	fireEvent.click(screen.getByRole('button', { name: 'Hide both pages' }));
	await settle();
	expect(h.shown.at(-1)).toBe(page('Mine'));
	fireEvent.click(screen.getByRole('button', { name: 'Show both pages' }));
	fireEvent.click(screen.getByText('Discard mine'));
	await waitFor(() => expect(screen.queryByTestId('both-pages')).toBeNull());
	await settle();
	expect(h.shown.at(-1)).toBeNull();
	expect(code().value).toBe(page('Theirs'));
});

it('another version is picked: the unsaved text stays with its own page', async () => {
	const at = (path: string) => (
		<QueryClientProvider client={client}>
			<StudioLoupe path={path} paneId="p1" />
		</QueryClientProvider>
	);
	const client = new QueryClient();
	h.disk.set('/p/b.html', page('B'));
	const r = render(at(PATH));
	await screen.findByTitle('page');
	await settle();
	fireEvent.change(code(), { target: { value: page('Mine') } });
	await pause();
	r.rerender(at('/p/b.html'));
	await settle();
	await pause();
	expect(code().value).toBe(page('B'));
	expect([...h.under]).toEqual([PATH]);
	r.rerender(at(PATH));
	await settle();
	await settle();
	expect(h.shown.at(-1)).toBe(page('Mine'));
});
