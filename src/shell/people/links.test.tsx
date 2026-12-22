// Links to files: hidden behind the server's setting, "Turn off" that says so
// when it didn't work, and other people's links for a server admin only.

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	accessStatus: vi.fn(),
	accessFileLinksList: vi.fn(),
	accessFileLinkRevoke: vi.fn(),
	accessFileLinksAdminList: vi.fn(),
	accessFileLinkAdminRevoke: vi.fn(),
}));
vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	...mocks,
}));
vi.mock('@tanstack/react-router', async () => (await import('./test-router')).linkOnly);

import type { AccessStatus, FileLinkView } from '@/lib/access/client';

import { LinksTab } from './links';

const status = (over: Partial<AccessStatus> = {}, admin = false): AccessStatus =>
	({
		tier: 't1',
		store: 'ok',
		principal: { principalId: 'me', username: 'ada', isAdmin: admin },
		credential: { via: 'session', deviceId: null, tier: 'full' },
		caps: [],
		adminStrength: true,
		publicUrl: 'https://box.example',
		sharingEnabled: true,
		fileLinksEnabled: true,
		share: null,
		...over,
	}) as AccessStatus;

const link = (over: Partial<FileLinkView> = {}): FileLinkView => ({
	linkId: 'l1',
	name: 'deck.pdf',
	path: '/home/ada/deck.pdf',
	previewKind: 'pdf',
	createdAt: 1,
	expiresAt: null,
	revokedAt: null,
	revokedReason: null,
	hasPasscode: false,
	lockedUntil: null,
	openCount: 3,
	downloadCount: 1,
	firstOpenedAt: 2,
	lastOpenedAt: 3,
	state: 'live',
	...over,
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

const confirm = async (name: string) =>
	fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name }));

describe('links to files', () => {
	it('asks for nothing while the server has them off, and says so', async () => {
		mocks.accessStatus.mockResolvedValue(status({ fileLinksEnabled: false }));
		render(<LinksTab />);
		expect(await screen.findByText(/Links to files are off on/)).toBeTruthy();
		expect(mocks.accessFileLinksList).not.toHaveBeenCalled();
	});

	it('on one computer it says a server is needed', async () => {
		mocks.accessStatus.mockResolvedValue(status({ tier: 't0' }));
		render(<LinksTab />);
		expect(await screen.findByText('Links to files need an Ikenga server')).toBeTruthy();
	});

	it('turns one off after a question', async () => {
		mocks.accessStatus.mockResolvedValue(status());
		mocks.accessFileLinksList.mockResolvedValue({ links: [link()] });
		mocks.accessFileLinkRevoke.mockResolvedValue({ revoked: true });
		render(<LinksTab />);
		fireEvent.click(await screen.findByRole('button', { name: 'Turn off the link to deck.pdf' }));
		expect(mocks.accessFileLinkRevoke).not.toHaveBeenCalled();
		await confirm('Turn off');
		await waitFor(() => expect(mocks.accessFileLinkRevoke).toHaveBeenCalledWith('l1'));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(mocks.accessFileLinksAdminList).not.toHaveBeenCalled();
	});

	it('a refusal says the link still works', async () => {
		mocks.accessStatus.mockResolvedValue(status());
		mocks.accessFileLinksList.mockResolvedValue({ links: [link()] });
		mocks.accessFileLinkRevoke.mockRejectedValue(new Error('forbidden: no'));
		render(<LinksTab />);
		fireEvent.click(await screen.findByRole('button', { name: 'Turn off the link to deck.pdf' }));
		await confirm('Turn off');
		expect((await screen.findByRole('alert')).textContent).toMatch(/deck.pdf still works/);
	});

	it('names the links that are left when turning off all fails part way', async () => {
		mocks.accessStatus.mockResolvedValue(status());
		mocks.accessFileLinksList.mockResolvedValue({
			links: [link(), link({ linkId: 'l2', name: 'b.md' })],
		});
		mocks.accessFileLinkRevoke.mockImplementation(async (id: string) => {
			if (id === 'l2') throw new Error('internal: busy');
			return { revoked: true };
		});
		render(<LinksTab />);
		fireEvent.click(await screen.findByRole('button', { name: 'Turn off all' }));
		await confirm('Turn off');
		expect((await screen.findByRole('alert')).textContent).toBe(
			'1 of 2 may still be on: b.md. Busy.'
		);
	});

	it('hides ended links until asked, with nothing to turn off', async () => {
		mocks.accessStatus.mockResolvedValue(status());
		mocks.accessFileLinksList.mockResolvedValue({
			links: [link({ state: 'revoked', revokedAt: 9, revokedReason: 'owner' })],
		});
		render(<LinksTab />);
		expect(await screen.findByText('No links are on')).toBeTruthy();
		fireEvent.click(screen.getByRole('checkbox', { name: 'Show ended' }));
		expect(await screen.findByText('deck.pdf')).toBeTruthy();
		expect(screen.queryByRole('button', { name: /Turn off/ })).toBeNull();
	});

	it('a failed read is never "no links"', async () => {
		mocks.accessStatus.mockResolvedValue(status());
		mocks.accessFileLinksList.mockRejectedValue(new Error('internal: broken'));
		render(<LinksTab />);
		expect(await screen.findByText('Couldn’t load your links')).toBeTruthy();
		expect(screen.queryByText('No links are on')).toBeNull();
	});

	it('only an admin can choose someone else’s, and turns those off as an admin', async () => {
		mocks.accessFileLinksList.mockResolvedValue({ links: [] });
		mocks.accessStatus.mockResolvedValue(status());
		render(<LinksTab owner="tobi" />);
		await screen.findByText('No links are on');
		expect(screen.queryByRole('combobox', { name: 'Whose links' })).toBeNull();
		expect(mocks.accessFileLinksAdminList).not.toHaveBeenCalled();
		cleanup();

		mocks.accessStatus.mockResolvedValue(status({}, true));
		mocks.accessFileLinksAdminList.mockResolvedValue({
			links: [{ ...link(), ownerPrincipalId: 'tobi', ownerUsername: 'tobi' }],
		});
		mocks.accessFileLinkAdminRevoke.mockResolvedValue({ revoked: 1 });
		render(<LinksTab owner="tobi" />);
		fireEvent.click(await screen.findByRole('button', { name: 'Turn off the link to deck.pdf' }));
		await confirm('Turn off');
		await waitFor(() =>
			expect(mocks.accessFileLinkAdminRevoke).toHaveBeenCalledWith({ linkId: 'l1' })
		);
	});
});
