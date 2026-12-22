// A file's "Share…": a link when the server allows them, else an invitation;
// the passcode is asked for only when chosen; the link is shown once.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	accessStatus: vi.fn(),
	accessFileLinkCreate: vi.fn(),
	accessPolicyGet: vi.fn(),
}));
vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	...mocks,
}));

import { useShellStore } from '@/lib/shell/shell-store';

import { useShareFileStore } from './share-file';
import { ShareFileHost } from './share-file-host';

const status = (fileLinksEnabled: boolean) => ({
	tier: 't1',
	principal: { principalId: 'me', username: 'ada', isAdmin: false },
	credential: { via: 'session', deviceId: null, tier: 'full' },
	adminStrength: true,
	fileLinksEnabled,
	share: null,
});

// The switch measures itself; jsdom has nothing to measure with.
vi.stubGlobal(
	'ResizeObserver',
	class {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
);

const before = useShellStore.getState().activeProject;
beforeEach(() => {
	useShellStore.setState({ activeProject: { root_path: '/srv/music' } as never });
	mocks.accessPolicyGet.mockRejectedValue(new Error('internal: x'));
	mocks.accessFileLinkCreate.mockResolvedValue({
		linkId: 'l',
		url: '/f/example',
		name: 'q3.md',
		size: 1,
		previewKind: 'text',
		expiresAt: null,
		hasPasscode: true,
	});
});
afterEach(() => {
	act(() => useShareFileStore.getState().close());
	cleanup();
	vi.clearAllMocks();
	useShellStore.setState({ activeProject: before });
});

const share = () => {
	render(<ShareFileHost />);
	act(() => useShareFileStore.getState().open('reports/q3.md'));
};

describe('sharing one file', () => {
	it('sends the passcode only when it is asked for, and needs six characters', async () => {
		mocks.accessStatus.mockResolvedValue(status(true));
		share();
		expect(await screen.findByRole('dialog', { name: 'Share q3.md by link' })).toBeTruthy();
		expect(screen.queryByLabelText('Passcode')).toBeNull();
		fireEvent.click(screen.getByRole('switch', { name: 'Ask for a passcode' }));
		const field = screen.getByLabelText('Passcode');
		fireEvent.click(screen.getByRole('button', { name: 'Create link' }));
		expect(screen.getByText(/Type a passcode of 6/)).toBeTruthy();
		fireEvent.change(field, { target: { value: 'abc' } });
		fireEvent.click(screen.getByRole('button', { name: 'Create link' }));
		expect(mocks.accessFileLinkCreate).not.toHaveBeenCalled();
		fireEvent.change(field, { target: { value: 'abcdef' } });
		fireEvent.click(screen.getByRole('radio', { name: 'Never' }));
		fireEvent.click(screen.getByRole('button', { name: 'Create link' }));
		await waitFor(() =>
			expect(mocks.accessFileLinkCreate).toHaveBeenCalledWith({
				path: '/srv/music/reports/q3.md',
				never: true,
				passcode: 'abcdef',
			})
		);
		expect(await screen.findByRole('dialog', { name: 'Send the link to q3.md' })).toBeTruthy();
		expect(screen.getByText(/It works until you turn it off/)).toBeTruthy();
		// The passcode isn't repeated beside the link.
		expect(document.body.textContent).not.toContain('abcdef');
	});

	it('a passcode typed and then switched off isn’t sent', async () => {
		mocks.accessStatus.mockResolvedValue(status(true));
		share();
		const asks = await screen.findByRole('switch', { name: 'Ask for a passcode' });
		fireEvent.click(asks);
		fireEvent.change(screen.getByLabelText('Passcode'), { target: { value: 'abcdef' } });
		fireEvent.click(asks);
		fireEvent.click(screen.getByRole('button', { name: 'Create link' }));
		await waitFor(() =>
			expect(mocks.accessFileLinkCreate).toHaveBeenCalledWith({
				path: '/srv/music/reports/q3.md',
				expiresInDays: 7,
			})
		);
	});

	it('says no link was made when the server refuses', async () => {
		mocks.accessStatus.mockResolvedValue(status(true));
		mocks.accessFileLinkCreate.mockRejectedValue(new Error('forbidden: too many links'));
		share();
		fireEvent.click(await screen.findByRole('button', { name: 'Create link' }));
		expect((await screen.findByRole('alert')).textContent).toBe(
			'No link was made. Too many links.'
		);
	});

	it('with links off, it invites someone to that one file', async () => {
		mocks.accessStatus.mockResolvedValue(status(false));
		share();
		expect(await screen.findByRole('dialog', { name: /^Invite someone to/ })).toBeTruthy();
		expect((screen.getByLabelText('Which file') as HTMLInputElement).value).toBe('reports/q3.md');
		expect((screen.getByRole('radio', { name: 'Guest' }) as HTMLInputElement).checked).toBe(true);
	});
});
