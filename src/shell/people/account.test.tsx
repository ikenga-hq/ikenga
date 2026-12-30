// WP-76: D-05 `profile-account` (G-ACCESS §2.2, G-98) and "Shared with you"
// / share mode (§4.5.2).

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetShareModeForTests, currentShare, withShareQuery } from '@/lib/transport';
import { __setT1SessionForTests } from '@/lib/transport/t1-session';

import { AccountBlock, changePassword } from './account';
import { filesTrust } from './members-model';
import { roleLine, ShareSession, ShareStrip } from './share-session';
import { type ShareView, selectionOf } from './shared-with-you';

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
	fetchMock.mockReset();
	vi.stubGlobal('fetch', fetchMock);
	sessionStorage.clear();
	__resetShareModeForTests();
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	__setT1SessionForTests(false);
});

describe('AccountBlock', () => {
	const ME = {
		principal_id: '01890a5d-ac96-774b-bcce-b302099a8057',
		username: 'ned',
		is_admin: true,
	};
	const open = () => {
		__setT1SessionForTests(true, ME);
		fetchMock.mockImplementation(async (url) =>
			url === '/auth/me' ? new Response(JSON.stringify(ME)) : new Response('{}', { status: 500 })
		);
		render(<AccountBlock />);
	};
	const type = (label: string, value: string) =>
		fireEvent.change(screen.getByLabelText(label), { target: { value } });

	it('says who is signed in, as what, with the account id', () => {
		open();
		expect(screen.getByText('Signed in as ned')).toBeTruthy();
		expect(screen.getByText(/^Admin on localhost/).textContent).toContain(ME.principal_id);
		expect(screen.queryByText(/Syncs/)).toBeNull();
	});

	it('checks a new password before sending it, each problem at its own field', async () => {
		open();
		fireEvent.click(screen.getByRole('button', { name: 'Change…' }));
		const save = await screen.findByRole('button', { name: 'Change password' });
		const problem = (label: string) =>
			screen.getByLabelText(label).getAttribute('aria-invalid') === 'true'
				? screen.getByRole('alert').textContent
				: null;
		fireEvent.click(save);
		expect(problem('Current password')).toMatch(/Type your current/);
		type('Current password', 'old');
		type('New password', 'short');
		fireEvent.click(save);
		expect(problem('New password')).toMatch(/12 characters/);
		type('New password', 'long enough now');
		type('New password again', 'long enough not');
		fireEvent.click(save);
		expect(problem('New password again')).toMatch(/don’t match/);
		expect(fetchMock.mock.calls.some(([u]) => u === '/auth/password')).toBe(false);
	});

	it('a sign-out that failed doesn’t look done', async () => {
		open();
		fireEvent.click(screen.getByRole('button', { name: 'Sign out…' }));
		expect(await screen.findByText(/your paired devices stay paired/)).toBeTruthy();
		fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
		await waitFor(() =>
			expect(screen.getByRole('alert').textContent).toMatch(/still signed in.*HTTP 500/)
		);
		fetchMock.mockRejectedValueOnce(new TypeError('x'));
		fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
		await waitFor(() =>
			expect(screen.getByRole('alert').textContent).toMatch(/may still be signed in/)
		);
	});

	it('maps /auth/password answers to the field they are about', async () => {
		fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
		await expect(changePassword('a', 'b'.repeat(12))).resolves.toEqual({ ok: true });
		const [url, init] = fetchMock.mock.calls[0]!;
		expect(url).toBe('/auth/password');
		expect(JSON.parse(String(init?.body))).toEqual({ current: 'a', new: 'b'.repeat(12) });
		const said = async (status: number, body: unknown, headers?: Record<string, string>) => {
			fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status, headers }));
			return changePassword('a', 'b');
		};
		expect(await said(401, { code: 'invalid_credentials' })).toMatchObject({ at: 'current' });
		expect(await said(401, { code: 'unauthenticated' })).toMatchObject({
			at: 'form',
			message: expect.stringMatching(/signed out/),
		});
		expect(await said(400, { code: 'password_too_short' })).toMatchObject({ at: 'next' });
		expect(await said(429, {}, { 'Retry-After': '30' })).toMatchObject({
			message: 'Too many tries. Try again in 30 seconds.',
		});
	});
});

describe('share mode', () => {
	const view: ShareView = {
		projectKey: '01890a5d-ac96-774b-bcce-b302099a8057/royalti-co',
		ownerPrincipalId: '01890a5d-ac96-774b-bcce-b302099a8057',
		ownerUsername: 'ada',
		projectId: 'royalti-co',
		projectName: 'royalti-co',
		role: 'reviewer',
		scope: 'project',
		artifactPath: null,
		expiresAt: null,
		addedAt: 1,
	};

	it('says the role, and the file when it is only one', () => {
		expect(roleLine(selectionOf(view))).toBe('You’re a Reviewer.');
		expect(
			roleLine(selectionOf({ ...view, role: 'operator', scope: 'artifact', artifactPath: 'a.md' }))
		).toBe('You’re an Operator on a.md.');
	});

	it('selecting a share tags every WebSocket URL and shows the banner', async () => {
		const { setShareMode } = await import('@/lib/transport');
		expect(withShareQuery('ws://h/ws/fs')).toBe('ws://h/ws/fs');
		setShareMode(selectionOf(view));
		expect(currentShare()?.projectKey).toBe(view.projectKey);
		expect(withShareQuery('ws://h/ws/chat/x?token=t')).toBe(
			`ws://h/ws/chat/x?token=t&share=${encodeURIComponent(view.projectKey)}`
		);
		render(<ShareStrip />);
		expect(screen.getByText('Shared by ada.')).toBeTruthy();
		expect(screen.getByRole('button', { name: 'Back to my projects' })).toBeTruthy();
		setShareMode(null);
		expect(withShareQuery('ws://h/ws/fs')).toBe('ws://h/ws/fs');
	});

	it('says a project can only be read while its owner has no access, and stops saying it', async () => {
		const { setShareMode } = await import('@/lib/transport');
		const { connectionStateStore } = await import('@/lib/transport/connection-state');
		__setT1SessionForTests(true);
		setShareMode(selectionOf({ ...view, role: 'operator' }));
		render(<ShareSession strip />);
		expect(screen.getByText('You’re an Operator.')).toBeTruthy();
		const now = (readOnly: boolean) => {
			fetchMock.mockImplementation(async (_url, init) => {
				const { cmd } = JSON.parse(String(init?.body)) as { cmd: string };
				const data = cmd === 'access_shares_list' ? [{ ...view, readOnly }] : {};
				return new Response(JSON.stringify({ ok: true, data }));
			});
			// The server closed a socket, and it is back.
			act(() => {
				connectionStateStore.accessLost('caps_changed');
				connectionStateStore.socketConnected('s');
			});
		};
		now(true);
		expect(
			await screen.findByText(
				'You can only read it for now: ada no longer has access to this server.'
			)
		).toBeTruthy();
		expect(currentShare()?.readOnly).toBe(true);
		now(false);
		expect(await screen.findByText('You’re an Operator.')).toBeTruthy();
	});

	it('covers the project once the server says the access is gone, and only then', async () => {
		const { setShareMode, WebRemoteTransport } = await import('@/lib/transport');
		setShareMode(selectionOf(view));
		const { container } = render(<ShareSession />);
		const call = (status: number, error: string) => {
			fetchMock.mockResolvedValueOnce(
				new Response(JSON.stringify({ ok: false, error }), { status })
			);
			return act(async () => {
				await new WebRemoteTransport().invoke('fs_list', {}).catch(() => {});
			});
		};
		await call(403, 'forbidden: missing=dispatch');
		await call(404, 'not_found: no such comment');
		await call(500, 'no such shared project');
		expect(container.hasAttribute('inert')).toBe(false);
		await call(404, 'not_found: no such shared project');
		expect(
			await screen.findByRole('heading', { name: 'You no longer have access to royalti-co' })
		).toBeTruthy();
		expect(screen.getByText(/ask ada for a new invitation/)).toBeTruthy();
		expect(container.hasAttribute('inert')).toBe(true);
	});

	it('an access that ran out ends the same way', async () => {
		const { setShareMode, WebRemoteTransport } = await import('@/lib/transport');
		setShareMode(selectionOf(view));
		render(<ShareSession />);
		fetchMock.mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					ok: false,
					error: 'forbidden: expired: your access to this shared project has expired',
				}),
				{ status: 403 }
			)
		);
		await act(async () => {
			await new WebRemoteTransport().invoke('fs_list', {}).catch(() => {});
		});
		expect(await screen.findByRole('button', { name: 'Back to my projects' })).toBeTruthy();
	});

	it('in someone else’s project, the scripts and the account are the owner’s', async () => {
		const { setShareMode } = await import('@/lib/transport');
		expect(filesTrust('project')).toMatch(/you or your agents run.*with your account/);
		setShareMode(selectionOf({ ...view, role: 'operator' }));
		expect(filesTrust('project')).toMatch(
			/the owner or their agents run.*with the owner’s account/
		);
	});

	it('refuses a malformed selection', async () => {
		const { setShareMode } = await import('@/lib/transport');
		setShareMode({ ...selectionOf(view), projectKey: 'not-a-key' });
		expect(currentShare()).toBeNull();
	});
});
