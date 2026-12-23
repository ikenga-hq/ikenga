// honest-failure-states D-20 — `NotificationToastBridge` end to end on the TS
// side: the live-sync callback it registers must queue a toast for `created`
// and stay silent for `updated` (copy changed within one episode).

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NotificationRow, NotificationsChangedEvent } from '@/lib/tauri-cmd';

const captured: { onEvent: ((event: NotificationsChangedEvent) => void) | null } = {
	onEvent: null,
};

vi.mock('@/lib/queries/notifications', () => ({
	useNotificationsLiveSync: (onEvent?: (event: NotificationsChangedEvent) => void) => {
		captured.onEvent = onEvent ?? null;
	},
}));

import { makeLeaf } from '@/lib/panes/pane-reducer';
import { usePaneStore } from '@/lib/panes/pane-store';
import { resetConversationsForTests } from '@/shell/conversations/store';
import { NotificationToastBridge } from './floating-toast-chip';

const ROW: NotificationRow = {
	id: 1,
	kind: 'system',
	title: 'WSL has no network · Ubuntu',
	body: null,
	action: { kind: 'fix.wsl_network', distro: 'Ubuntu', state: 'no_route' },
	source: 'wsl.health',
	dedupeKey: 'wsl:network:ubuntu',
	count: 1,
	createdAt: 1,
	updatedAt: 1,
	readAt: null,
	resolvedAt: null,
};

function fire(event: NotificationsChangedEvent) {
	act(() => {
		captured.onEvent?.(event);
	});
}

afterEach(() => {
	cleanup();
	captured.onEvent = null;
});

describe('NotificationToastBridge', () => {
	it('an "updated" event refreshes silently: no toast is queued', () => {
		render(<NotificationToastBridge />);
		expect(captured.onEvent).not.toBeNull();

		fire({
			reason: 'updated',
			notification: { ...ROW, title: 'WSL DNS is failing · Ubuntu' },
			muted: false,
		});
		expect(screen.queryByText('WSL DNS is failing · Ubuntu')).toBeNull();
	});

	it('a "created" event shows the row as a toast', () => {
		render(<NotificationToastBridge />);
		fire({ reason: 'created', notification: ROW, muted: false });
		expect(screen.getByText('WSL has no network · Ubuntu')).toBeTruthy();
	});

	it('stays quiet about the conversation in front of the person, and only that one', () => {
		resetConversationsForTests({ enabled: true });
		const leaf = makeLeaf({ kind: 'conversation', sessionId: 's1' });
		usePaneStore.setState({ root: leaf, focusedId: leaf.id });
		const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
		render(<NotificationToastBridge />);
		const about = (id: number, sessionId: string, title: string): NotificationRow => ({
			...ROW,
			id,
			title,
			action: { kind: 'open.session', requestId: 'r', sessionId, expiresAtMs: 9e15 },
		});
		const failed: NotificationRow = {
			...ROW,
			title: 'It failed',
			action: { kind: 'open.chi_run', runId: 's1', status: 'failed' },
		};
		fire({ reason: 'created', notification: about(2, 's1', 'Asked here'), muted: false });
		fire({ reason: 'created', notification: failed, muted: false });
		expect(screen.queryByText('Asked here')).toBeNull();
		expect(screen.queryByText('It failed')).toBeNull();
		fire({ reason: 'created', notification: about(3, 's2', 'Asked elsewhere'), muted: false });
		expect(screen.getByText('Asked elsewhere')).toBeTruthy();
		cleanup();

		// The window is behind another one: say it.
		focus.mockReturnValue(false);
		render(<NotificationToastBridge />);
		fire({ reason: 'created', notification: about(4, 's1', 'Asked while away'), muted: false });
		expect(screen.getByText('Asked while away')).toBeTruthy();
		focus.mockRestore();
		resetConversationsForTests();
	});
});
