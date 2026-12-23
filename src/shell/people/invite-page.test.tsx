// WP-76: `/remote/invite` (G-ACCESS §7.3): the token rides the fragment;
// inspect, then accept as a new account (only when allowed) or as the
// signed-in one; success opens the share.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetShareModeForTests, currentShare } from '@/lib/transport';
import { LAND_KEY } from '@/shell/people/share-landing';
import {
	__resetInviteTokenForTests,
	InvitePage,
	inviteProblem,
	selectionFromAccept,
	tokenFromHash,
} from '@/routes/remote/invite';

const fetchMock = vi.fn<typeof fetch>();
const TOKEN = 'iki1.01890a5d-ac96-774b-bcce-b302099a8057.c2VjcmV0';
const INFO = {
	ok: true,
	project_name: 'royalti-co',
	owner_username: 'ned',
	role: 'reviewer',
	scope: 'project',
	expires_at: Date.now() + 86_400_000,
	allow_new_account: true,
};

beforeEach(() => {
	fetchMock.mockReset();
	vi.stubGlobal('fetch', fetchMock);
	sessionStorage.clear();
	__resetShareModeForTests();
	__resetInviteTokenForTests();
	window.history.replaceState(null, '', `/remote/invite#t=${TOKEN}`);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function json(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), { status });
}

describe('invite helpers', () => {
	it('reads only an iki1 token from the fragment', () => {
		expect(tokenFromHash(`#t=${TOKEN}`)).toBe(TOKEN);
		expect(tokenFromHash('#t=ikd1.x.y')).toBeNull();
		expect(tokenFromHash('')).toBeNull();
	});

	it('puts each refusal where it belongs, in words', () => {
		const say = (status: number, message?: string) =>
			inviteProblem(status, message ? { message } : null);
		expect(say(410)).toMatchObject({ at: 'page', title: 'This invitation doesn’t work any more' });
		expect(say(429)).toMatchObject({ at: 'page', title: 'Too many tries' });
		// As `ProvisionError` and `invites::accept` write them.
		expect(say(409, 'an account named `tomi` already exists')).toEqual({
			at: 'username',
			text: 'That name isn’t available. Choose another.',
		});
		expect(say(409, 'a host user or group named `ik-tomi` already exists')).toMatchObject({
			at: 'username',
		});
		expect(say(409, 'you already have access to this project')).toMatchObject({
			title: 'You already have access',
		});
		expect(say(409, 'this is your own project — you are its Owner')).toMatchObject({
			title: 'This is your own project',
		});
		expect(say(400, 'password must be at least 12 characters')).toEqual({
			at: 'password',
			text: 'Use 12 characters or more.',
		});
		expect(say(400, 'username is empty')).toMatchObject({ at: 'username' });
		expect(say(403, 'provision_failed: reason=max_accounts — no room')).toMatchObject({
			at: 'form',
			text: expect.stringMatching(/no room/),
		});
		expect(say(500, 'sql: secret detail')).toMatchObject({
			at: 'form',
			text: expect.not.stringMatching(/secret/),
		});
	});

	it('opens the share with the scope fixed at issue (WP76-R7)', () => {
		const base = {
			projectKey: '01890a5d-ac96-774b-bcce-b302099a8057/royalti-co',
			ownerPrincipalId: '01890a5d-ac96-774b-bcce-b302099a8057',
			projectId: 'royalti-co',
			projectName: 'royalti-co',
		};
		expect(
			selectionFromAccept({
				...base,
				role: 'guest',
				ownerUsername: 'ned',
				scope: 'artifact',
				artifactPath: 'plans/board.html',
			})
		).toMatchObject({ scope: 'artifact', artifactPath: 'plans/board.html', ownerUsername: 'ned' });
		const project = selectionFromAccept({ ...base, role: 'operator' });
		expect(project.scope).toBe('project');
		expect(project.ownerUsername).toBeNull();
		expect('artifactPath' in project).toBe(false);
	});
});

describe('InvitePage', () => {
	it('a second mount after the fragment was dropped still has the token', async () => {
		fetchMock.mockImplementation(async (url) => {
			if (url === '/access/invite/inspect') return json(INFO);
			if (url === '/auth/me') return json({}, 401);
			return json({}, 404);
		});
		const first = render(<InvitePage />);
		expect(await screen.findByRole('form', { name: 'Accept the invitation' })).toBeTruthy();
		expect(window.location.hash).toBe('');
		first.unmount();
		render(<InvitePage />);
		expect(await screen.findByRole('form', { name: 'Accept the invitation' })).toBeTruthy();
		expect(screen.queryByText(/isn’t complete/)).toBeNull();
	});

	it('inspects, then creates an account and opens the share', async () => {
		fetchMock.mockImplementation(async (url) => {
			if (url === '/access/invite/inspect') return json(INFO);
			if (url === '/auth/me') return json({}, 401);
			if (url === '/access/invite/accept')
				return json({
					ok: true,
					share: {
						projectKey: '01890a5d-ac96-774b-bcce-b302099a8057/royalti-co',
						ownerPrincipalId: '01890a5d-ac96-774b-bcce-b302099a8057',
						projectId: 'royalti-co',
						projectName: 'royalti-co',
						role: 'reviewer',
					},
				});
			return json({}, 404);
		});
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		render(<InvitePage />);
		expect(await screen.findByRole('form', { name: 'Accept the invitation' })).toBeTruthy();
		expect(window.location.hash).toBe('');
		fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'tomi' } });
		fireEvent.change(screen.getByLabelText(/Password/), {
			target: { value: 'correct horse battery' },
		});
		fireEvent.click(screen.getByRole('button', { name: 'Make account and join' }));
		await waitFor(() => expect(currentShare()?.projectId).toBe('royalti-co'));
		const accept = fetchMock.mock.calls.find(([u]) => u === '/access/invite/accept')!;
		expect(JSON.parse(String(accept[1]?.body))).toEqual({
			token: TOKEN,
			username: 'tomi',
			password: 'correct horse battery',
		});
		// A project-scope accept marks no landing.
		expect(sessionStorage.getItem(LAND_KEY)).toBeNull();
		err.mockRestore();
	});

	it('an artifact accept marks the landing so the Guest opens the shared file', async () => {
		const key = '01890a5d-ac96-774b-bcce-b302099a8057/royalti-co';
		fetchMock.mockImplementation(async (url) => {
			if (url === '/access/invite/inspect') return json({ ...INFO, scope: 'artifact' });
			if (url === '/auth/me') return json({}, 401);
			if (url === '/access/invite/accept')
				return json({
					ok: true,
					share: {
						projectKey: key,
						ownerPrincipalId: '01890a5d-ac96-774b-bcce-b302099a8057',
						projectId: 'royalti-co',
						projectName: 'royalti-co',
						role: 'guest',
						scope: 'artifact',
						artifactPath: 'docs/brief.html',
					},
				});
			return json({}, 404);
		});
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		render(<InvitePage />);
		await screen.findByRole('form', { name: 'Accept the invitation' });
		fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'tomi' } });
		fireEvent.change(screen.getByLabelText(/Password/), {
			target: { value: 'correct horse battery' },
		});
		fireEvent.click(screen.getByRole('button', { name: 'Make account and join' }));
		await waitFor(() => expect(currentShare()?.scope).toBe('artifact'));
		expect(sessionStorage.getItem(LAND_KEY)).toBe(key);
		err.mockRestore();
	});

	const answers = (map: Record<string, () => Response | Promise<Response>>) =>
		fetchMock.mockImplementation(async (url) => (map[String(url)] ?? (() => json({}, 401)))());
	const submit = () =>
		fireEvent.submit(screen.getByRole('form', { name: 'Accept the invitation' }));
	const type = (label: string, value: string) =>
		fireEvent.change(screen.getByLabelText(label), { target: { value } });

	it('for existing accounts: only signing in, and what the role normally gives', async () => {
		answers({ '/access/invite/inspect': () => json({ ...INFO, allow_new_account: false }) });
		render(<InvitePage />);
		expect(await screen.findByRole('button', { name: 'Sign in and join' })).toBeTruthy();
		expect(screen.queryByRole('radio')).toBeNull();
		expect(screen.getByText(/already has an account/)).toBeTruthy();
		expect(screen.getByText(/Normally that means you can read files/)).toBeTruthy();
	});

	it('a wrong password keeps the invitation; signing in and then failing keeps the sign-in', async () => {
		let login = 401;
		let me: Record<string, unknown> | null = null;
		answers({
			'/access/invite/inspect': () => json(INFO),
			'/auth/me': () => (me ? json(me) : json({}, 401)),
			'/auth/login': () => {
				if (login === 204) me = { principal_id: 'p', username: 'tomi', is_admin: false };
				return new Response(null, { status: login });
			},
			'/access/invite/accept': () => json({ message: 'x' }, 500),
		});
		render(<InvitePage />);
		fireEvent.click(await screen.findByRole('radio', { name: 'I have one' }));
		type('Username', 'tomi');
		type('Password', 'wrong');
		submit();
		expect((await screen.findByRole('alert')).textContent).toBe('Wrong username or password.');
		login = 204;
		type('Password', 'right');
		submit();
		expect(await screen.findByRole('button', { name: 'Join as tomi' })).toBeTruthy();
		expect(screen.getByRole('alert').textContent).toMatch(/HTTP 500/);
	});

	it('a name in use is said by the name, and the rest stays typed', async () => {
		answers({
			'/access/invite/inspect': () => json(INFO),
			'/access/invite/accept': () =>
				json({ error: 'conflict', message: 'an account named `tomi` already exists' }, 409),
		});
		render(<InvitePage />);
		await screen.findByRole('form', { name: 'Accept the invitation' });
		type('Username', 'tomi');
		type('Password', 'short');
		submit();
		expect(screen.getByRole('alert').textContent).toBe('Use 12 characters or more.');
		expect(fetchMock.mock.calls.some(([u]) => u === '/access/invite/accept')).toBe(false);
		type('Password', 'correct horse battery');
		submit();
		await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/isn’t available/));
		expect(screen.getByLabelText('Username').getAttribute('aria-invalid')).toBe('true');
		expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe(
			'correct horse battery'
		);
	});

	it('an invitation that doesn’t work says so, and guesses no reason', async () => {
		answers({ '/access/invite/inspect': () => json({ ok: false, error: 'gone' }, 410) });
		render(<InvitePage />);
		expect(
			await screen.findByRole('heading', { name: 'This invitation doesn’t work any more' })
		).toBeTruthy();
		expect(screen.getByRole('alert').textContent).toMatch(/expired, been used or been cancelled/);
		expect(screen.queryByRole('form')).toBeNull();
	});

	it('a server that can’t be reached doesn’t leave it opening for ever', async () => {
		let up = false;
		answers({
			'/access/invite/inspect': () => {
				if (!up) throw new TypeError('failed to fetch');
				return json(INFO);
			},
		});
		render(<InvitePage />);
		expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn’t reach/);
		up = true;
		fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
		expect(await screen.findByRole('heading', { name: 'Join royalti-co' })).toBeTruthy();
	});

	it('a link with its end missing asks for the whole link', async () => {
		window.history.replaceState(null, '', '/remote/invite');
		render(<InvitePage />);
		expect(await screen.findByRole('heading', { name: 'This link isn’t complete' })).toBeTruthy();
		expect(screen.getByRole('button', { name: 'Open Ikenga' })).toBeTruthy();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
