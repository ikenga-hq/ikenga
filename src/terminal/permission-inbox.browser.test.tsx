import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const t = vi.hoisted(() => ({
	browser: true,
	perm: 'default' as string,
	request: vi.fn(),
	granted: vi.fn(async () => false),
	on: {} as Record<string, (e: { payload: unknown }) => void>,
}));

vi.mock('@/lib/transport', () => ({
	isBrowserHost: () => t.browser,
	browserNotificationPermission: () => t.perm,
	isNotificationPermissionGranted: t.granted,
	requestNotificationPermission: t.request,
	sendNotification: vi.fn(),
	listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
		t.on[name] = cb;
		return () => {};
	}),
}));
vi.mock('@/shell/notifications/actions', () => ({
	decideHookRequest: vi.fn(),
	hostDecideBlock: () => null,
	refreshHostDecideBlock: async () => null,
}));

import { PermissionInbox } from './permission-inbox';

beforeEach(() => {
	t.browser = true;
	t.perm = 'default';
	t.request.mockReset();
	t.request.mockImplementation(async () => {
		t.perm = 'granted';
		return 'granted';
	});
	t.granted.mockClear();
});
afterEach(cleanup);

describe('PermissionInbox notification permission', () => {
	it('browser: no prompt on mount, an explicit enable button instead', async () => {
		await act(async () => {
			render(<PermissionInbox sessionId="s1" />);
		});
		expect(t.request).not.toHaveBeenCalled();
		const button = screen.getByRole('button', { name: 'Enable notifications' });
		await act(async () => {
			fireEvent.click(button);
		});
		expect(t.request).toHaveBeenCalledOnce();
		expect(screen.queryByRole('button', { name: 'Enable notifications' })).toBeNull();
	});

	it('browser: no button once permission is decided or unsupported', async () => {
		t.perm = 'unsupported';
		await act(async () => {
			render(<PermissionInbox sessionId="s1" />);
		});
		expect(screen.queryByRole('button', { name: 'Enable notifications' })).toBeNull();
	});

	it('desktop: still requests permission on mount, no button', async () => {
		t.browser = false;
		await act(async () => {
			render(<PermissionInbox sessionId="s1" />);
		});
		expect(t.request).toHaveBeenCalledOnce();
		expect(screen.queryByRole('button', { name: 'Enable notifications' })).toBeNull();
	});
});

describe('PermissionInbox requests', () => {
	const ask = (over: object) =>
		act(async () => {
			t.on['hooks://event']({
				payload: {
					hook_event_name: 'PermissionRequest',
					ikenga_terminal_id: 's1',
					tool_name: 'Bash',
					...over,
				},
			});
		});
	const over = (decision: string) =>
		act(async () => {
			t.on['hooks://decision']({ payload: { requestId: 'r1', decision } });
		});

	it('offers no buttons for a request only the terminal can answer', async () => {
		await act(async () => {
			render(<PermissionInbox sessionId="s1" />);
		});
		await ask({});
		expect(screen.getByText('Answer in the terminal.')).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
		expect(screen.queryByRole('checkbox')).toBeNull();
	});

	it('a held one can be answered here, and one that merely ended reads as neither', async () => {
		await act(async () => {
			render(<PermissionInbox sessionId="s1" />);
		});
		await ask({ request_id: 'r1', held: true });
		expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy();
		await over('ended');
		expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
		expect(screen.getByText(/^No longer waiting here/)).toBeTruthy();
		expect(screen.queryByText('denied')).toBeNull();
		await over('denied');
		expect(screen.getByText('denied')).toBeTruthy();
	});
});
