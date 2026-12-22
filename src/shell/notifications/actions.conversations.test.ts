// A notification about a conversation opens that conversation.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	openConversation: vi.fn(),
	openRunConversation: vi.fn(async (id: string) => id === 's1'),
	permissionDecide: vi.fn(async () => ({ resolved: true })),
	navigateFocused: vi.fn(),
}));
vi.mock('@/shell/conversations/open', () => ({
	openConversation: mocks.openConversation,
	openRunConversation: mocks.openRunConversation,
}));
vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	permissionDecide: mocks.permissionDecide,
}));
vi.mock('@/lib/panes/pane-store', () => ({
	usePaneStore: { getState: () => ({ navigateFocused: mocks.navigateFocused }) },
}));

import type { NotificationAction, NotificationRow } from '@/lib/tauri-cmd';
import { resetConversationsForTests } from '@/shell/conversations/store';
import { notificationActionButtons } from './actions';

const NOW = 1_800_000_000_000;
const row = (action: NotificationAction, resolvedAt: number | null = null) =>
	({ id: 7, kind: 'permission', action, createdAt: NOW, resolvedAt }) as NotificationRow;
const ask = {
	kind: 'permission.decide',
	via: 'session',
	requestId: 'r',
	sessionId: 's1',
	expiresAtMs: NOW + 1000,
};
const question = { ...ask, kind: 'open.session' };
const labels = (r: NotificationRow, block: string | null = null) =>
	notificationActionButtons(r, NOW, block).map((b) => b.label);

beforeEach(() => {
	vi.clearAllMocks();
	resetConversationsForTests({ enabled: true });
});
afterEach(() => resetConversationsForTests());

describe('notifications about a conversation', () => {
	it('an approval can be answered here or opened there', () => {
		const r = row(ask);
		expect(labels(r)).toEqual(['Allow once', 'Deny', 'Open conversation']);
		notificationActionButtons(r, NOW, null)[2].run();
		expect(mocks.openConversation).toHaveBeenCalledWith('s1');
	});

	it('one that is over, or answered elsewhere, still opens', () => {
		expect(labels(row(ask, NOW))).toEqual(['Open conversation']);
		expect(labels(row(ask), 'Answer on ada-phone')).toEqual(['Open conversation']);
	});

	it('a question is answered in the conversation', () => {
		expect(labels(row(question))).toEqual(['Answer']);
		expect(labels(row(question, NOW))).toEqual(['Open conversation']);
	});

	it('a run that is a conversation opens as one; any other goes to the runs', async () => {
		const run = (runId: string) =>
			notificationActionButtons(row({ kind: 'open.chi_run', runId, status: 'failed' }), NOW)[0];
		run('s1').run();
		run('r9').run();
		await vi.waitFor(() => expect(mocks.navigateFocused).toHaveBeenCalledTimes(1));
		expect(mocks.navigateFocused).toHaveBeenCalledWith('/automations?view=runs');
	});

	it('says what it said before while they are off', () => {
		resetConversationsForTests();
		expect(labels(row(ask))).toEqual(['Allow once', 'Deny']);
		expect(labels(row(question))).toEqual([]);
	});
});
