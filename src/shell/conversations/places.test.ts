// Where conversations live: panes, the address, iyke, and the store behind
// the lists.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cmd = vi.hoisted(() => ({
	settingsReadFile: vi.fn(),
	sessionList: vi.fn(),
	sessionGet: vi.fn(),
}));
vi.mock('@/lib/tauri-cmd', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/tauri-cmd')>()),
	...cmd,
}));

import { paneViewFromOpenPayload } from '@/lib/iyke/control-listener';
import { buildPanesPayload } from '@/lib/iyke/use-iyke-shell-sync';
import { getPaneAddress, parsePaneAddress } from '@/lib/panes/pane-address';
import { filterTreeViews } from '@/lib/panes/pane-persistence';
import { findLeaf, getLeafIdsInOrder, makeLeaf } from '@/lib/panes/pane-reducer';
import { usePaneStore } from '@/lib/panes/pane-store';
import type { PaneView } from '@/lib/panes/types';
import type { SessionRow } from '@/lib/transport/chat-client';
import { shouldCapitalizeLabel, viewLabel } from '@/shell/panes/pane-view-label';
import { groupShortcuts } from '@/shell/shortcuts-view';

import {
	closeConversation,
	conversationStarted,
	openConversation,
	openFileBeside,
	openNewSession,
	openRunConversation,
} from './open';
import {
	byAttention,
	inProject,
	lastSessionKind,
	NEW_CONVERSATION,
	refreshConversations,
	refreshConversationsSetting,
	resetConversationsForTests,
	updateConversation,
	useConversationsStore,
} from './store';

const row = (over: Partial<SessionRow>): SessionRow => ({
	id: 's1',
	engine_id: 'claude-code',
	title: 'Fix login redirect',
	cwd: '/w/shop',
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

const tabs = () =>
	getLeafIdsInOrder(usePaneStore.getState().root).map(
		(id) => findLeaf(usePaneStore.getState().root, id)?.tabs ?? []
	);
const convo = (sessionId: string): PaneView => ({ kind: 'conversation', sessionId });

beforeEach(() => {
	const root = makeLeaf({ kind: 'route', path: '/' });
	usePaneStore.setState({ root, focusedId: root.id, closedHistory: [], history: {} });
	localStorage.clear();
	resetConversationsForTests({ enabled: true, rows: [row({})], loaded: true });
	cmd.settingsReadFile.mockReset();
	cmd.sessionList.mockReset().mockResolvedValue([]);
	cmd.sessionGet.mockReset().mockRejectedValue(new Error('session_get: not_found: no'));
});
afterEach(() => resetConversationsForTests());

describe('the conversation pane', () => {
	it('opens once, wherever it is asked for', () => {
		openConversation('s1');
		openConversation('s1');
		expect(tabs()).toEqual([[{ kind: 'route', path: '/' }, convo('s1')]]);
	});

	it('is named after the session, in the person’s own capitals', () => {
		expect(viewLabel(convo('s1'))).toBe('Fix login redirect');
		expect(viewLabel(convo(NEW_CONVERSATION))).toBe('New session');
		expect(viewLabel(convo('unknown'))).toBe('Conversation');
		expect(shouldCapitalizeLabel(convo('s1'), 'fix login')).toBe(false);
	});

	it('takes the place of the New session tab, pin and all', () => {
		openNewSession();
		const { focusedId, setTabPinned } = usePaneStore.getState();
		setTabPinned(focusedId, 1, true);
		conversationStarted('s1');
		expect(tabs()).toEqual([
			[
				{ kind: 'route', path: '/' },
				{ ...convo('s1'), pinned: true },
			],
		]);
	});

	it('leaves every pane when it is deleted, even the last', () => {
		const leaf = makeLeaf(convo('s1'));
		usePaneStore.setState({ root: leaf, focusedId: leaf.id });
		closeConversation('s1');
		expect(tabs()).toEqual([[{ kind: 'route', path: '/' }]]);
		openConversation('s1');
		closeConversation('s1');
		expect(tabs()).toEqual([[{ kind: 'route', path: '/' }]]);
		expect(usePaneStore.getState().closedHistory).toEqual([]);
	});

	it('shows a file beside itself, reusing the neighbour', () => {
		openConversation('s1');
		const own = usePaneStore.getState().focusedId;
		openFileBeside(own, '/w/shop/a.ts');
		openFileBeside(own, '/w/shop/b.png');
		expect(tabs()).toHaveLength(2);
		expect(tabs()[1]).toEqual([
			{ kind: 'artifact', path: '/w/shop/a.ts' },
			{ kind: 'artifact', path: '/w/shop/b.png' },
		]);
	});

	it('is dropped, and nothing else, by a version that does not know it', () => {
		// The shipped check: a `switch` over the kinds it knows, so an unknown
		// one is not live.
		const older = (v: PaneView) => ['route', 'terminal', 'artifact'].includes(v.kind);
		openConversation('s1');
		const kept = filterTreeViews(usePaneStore.getState().root, older);
		expect(kept?.type === 'leaf' && kept.tabs).toEqual([{ kind: 'route', path: '/' }]);
	});
});

describe('addresses', () => {
	it('has no path to edit, but one can be typed', () => {
		expect(getPaneAddress(convo('s1'))).toBeNull();
		expect(parsePaneAddress('ikenga://session/3f2a-1')).toEqual(convo('3f2a-1'));
		expect(parsePaneAddress('ikenga://session/../../etc')).toBeNull();
	});
});

describe('iyke', () => {
	it('opens one, and says which one a tab is', () => {
		expect(paneViewFromOpenPayload({ kind: 'conversation', session_id: 's1' })).toEqual(
			convo('s1')
		);
		expect(paneViewFromOpenPayload({ kind: 'conversation' })).toEqual(convo(NEW_CONVERSATION));
		expect(paneViewFromOpenPayload({ kind: 'conversation', session_id: 'a b' })).toBeNull();
		const leaf = makeLeaf(convo('s1'));
		expect(buildPanesPayload(leaf, leaf.id, []).leaves[0].tabs[0]).toEqual({
			kind: 'conversation',
			title: 'Fix login redirect',
			sessionId: 's1',
		});
	});

	it('opens none while they are off', () => {
		resetConversationsForTests();
		expect(paneViewFromOpenPayload({ kind: 'conversation', session_id: 's1' })).toBeNull();
	});
});

describe('the setting', () => {
	it('is off unless the file says on, and survives a refused read', async () => {
		resetConversationsForTests();
		cmd.settingsReadFile.mockResolvedValue({ effective: { workspace: {} } });
		expect(await refreshConversationsSetting()).toBe(false);
		cmd.settingsReadFile.mockResolvedValue({ effective: { workspace: { conversations: true } } });
		expect(await refreshConversationsSetting()).toBe(true);
		cmd.settingsReadFile.mockRejectedValue(new Error('forbidden'));
		expect(await refreshConversationsSetting()).toBe(true);
	});

	it('keeps the keys out of the shortcuts list while off', () => {
		const has = () => groupShortcuts().some((g) => g.id === 'conversation');
		expect(has()).toBe(true);
		resetConversationsForTests();
		expect(has()).toBe(false);
	});
});

describe('the list', () => {
	it('puts what waits on the person first', () => {
		const rows = [
			row({ id: 'a', state: 'parked' }),
			row({ id: 'b', state: 'running' }),
			row({ id: 'c', state: 'needs_you' }),
			row({ id: 'd', state: 'failed' }),
		];
		expect(byAttention(rows).map((r) => r.id)).toEqual(['c', 'd', 'b', 'a']);
	});

	it('knows a session’s project by id first, then by folder', () => {
		const shop = { id: 'shop', root_path: '/w/shop' };
		expect(inProject(row({ cwd: '/w/shop/api' }), shop)).toBe(true);
		expect(inProject(row({ cwd: '/w/shopping' }), shop)).toBe(false);
		expect(inProject(row({ project_id: 'other' }), shop)).toBe(false);
	});

	it('keeps what it had when a read fails', async () => {
		cmd.sessionList.mockRejectedValue(new Error('offline'));
		await refreshConversations();
		expect(useConversationsStore.getState()).toMatchObject({
			rows: [{ id: 's1' }],
			error: 'offline',
		});
	});

	it('follows an open conversation at once, whatever an older read says', async () => {
		let answer: (rows: SessionRow[]) => void = () => {};
		cmd.sessionList
			.mockReturnValueOnce(new Promise((r) => (answer = r)))
			.mockResolvedValue([row({ title: 'New name' })]);
		const read = refreshConversations();
		updateConversation(row({ title: 'New name' }));
		expect(viewLabel(convo('s1'))).toBe('New name');
		answer([row({ title: 'Fix login redirect' })]);
		await read;
		expect(viewLabel(convo('s1'))).toBe('New name');
		updateConversation(row({ title: 'New name', archived_at: 1 }));
		expect(useConversationsStore.getState().rows).toEqual([]);
	});

	it('tells a run that is a conversation from one that is not', async () => {
		expect(await openRunConversation('s1')).toBe(true);
		expect(await openRunConversation('run-9')).toBe(false);
	});

	it('remembers how the last session was started', () => {
		expect(lastSessionKind()).toBe('conversation');
		openNewSession('terminal');
		expect(lastSessionKind()).toBe('terminal');
	});
});
