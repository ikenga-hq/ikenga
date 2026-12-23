// The T1 sign-in mode of the reauth overlay (G-PRINCIPAL §2.4, OD-12).

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useReauthStore } from '@/lib/transport/reauth-store';
import { __setT1SessionForTests } from '@/lib/transport/t1-session';
import { ReauthOverlay } from './reauth-overlay';

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
	fetchMock.mockReset();
	vi.stubGlobal('fetch', fetchMock);
	useReauthStore.setState({
		isOpen: true,
		errorMsg: null,
		retryAt: null,
		tokenInput: '',
		mode: 'auto',
		reason: 'expired',
	});
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	__setT1SessionForTests(false);
	useReauthStore.setState({ isOpen: false, errorMsg: null });
});

/** Waits for the button: after a failure it says so a moment before it is ready
 *  again, and the password is cleared in between. */
async function fill(username: string, password: string) {
	const go = await screen.findByRole('button', { name: 'Sign in' });
	fireEvent.change(screen.getByLabelText('Username'), { target: { value: username } });
	fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
	fireEvent.click(go);
}

describe('ReauthOverlay under T1', () => {
	it('asks for a username and password, not a token', () => {
		__setT1SessionForTests(true);
		render(<ReauthOverlay />);
		expect(screen.getByRole('form', { name: 'Sign in' })).toBeTruthy();
		expect(screen.getByLabelText('Username')).toBeTruthy();
		expect(screen.getByLabelText('Password').getAttribute('type')).toBe('password');
		expect(screen.queryByLabelText('Access token')).toBeNull();
	});

	it('signs in at /auth/login with the cookie and shows a failure', async () => {
		__setT1SessionForTests(true);
		fetchMock.mockResolvedValueOnce(
			new Response(JSON.stringify({ ok: false, code: 'invalid_credentials' }), { status: 401 })
		);
		render(<ReauthOverlay />);
		await fill('ada', 'wrong');
		await waitFor(() =>
			expect(screen.getByRole('alert').textContent).toBe('Wrong username or password.')
		);
		const [url, init] = fetchMock.mock.calls[0]!;
		expect(url).toBe('/auth/login');
		expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
		expect(JSON.parse(String(init?.body))).toEqual({ username: 'ada', password: 'wrong' });
		// The password field is cleared for the next try; the name stays.
		await waitFor(() =>
			expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('')
		);
		expect((screen.getByLabelText('Username') as HTMLInputElement).value).toBe('ada');
	});

	it('says the same for a wrong name and a wrong password, and marks the field', async () => {
		__setT1SessionForTests(true);
		const refused = () =>
			new Response(JSON.stringify({ ok: false, code: 'invalid_credentials' }), { status: 401 });
		fetchMock.mockImplementation(async () => refused());
		render(<ReauthOverlay />);
		const said: Array<string | null> = [];
		for (const name of ['ada', 'nobody-here']) {
			await fill(name, 'wrong');
			await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy());
			said.push((await screen.findByRole('alert')).textContent);
		}
		expect(said).toEqual(['Wrong username or password.', 'Wrong username or password.']);
		const password = screen.getByLabelText('Password');
		expect(password.getAttribute('aria-invalid')).toBe('true');
		expect(
			document.getElementById(password.getAttribute('aria-describedby') ?? '')?.textContent
		).toBe(said[0]);
		expect(document.activeElement).toBe(password);
	});

	it('too many tries: says how long, sends nothing meanwhile, then lets you try', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			__setT1SessionForTests(true);
			fetchMock.mockResolvedValue(
				new Response('{}', { status: 429, headers: { 'Retry-After': '20' } })
			);
			render(<ReauthOverlay />);
			await fill('ada', 'wrong');
			expect((await screen.findByRole('alert')).textContent).toBe(
				'Too many tries. Try again in 20 seconds.'
			);
			const button = await screen.findByRole('button', { name: /^Wait \d+ seconds$/ });
			fireEvent.click(button);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(21_000);
			expect(await screen.findByRole('button', { name: 'Sign in' })).toBeTruthy();
			expect(screen.queryByRole('alert')).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it('says when the server can’t be reached, or fails, without blaming the password', async () => {
		__setT1SessionForTests(true);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		fetchMock.mockRejectedValueOnce(new TypeError('failed to fetch'));
		render(<ReauthOverlay />);
		await fill('ada', 'right');
		expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn’t reach localhost/);
		fetchMock.mockResolvedValueOnce(new Response('', { status: 502 }));
		await fill('ada', 'right');
		await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/HTTP 502/));
	});

	it('covers what was on screen, for a screen reader too', () => {
		__setT1SessionForTests(true);
		const { container } = render(<ReauthOverlay />);
		expect(container.hasAttribute('inert')).toBe(true);
		expect(screen.getByRole('form', { name: 'Sign in' }).closest('[inert]')).toBeNull();
	});

	it('refuses an empty form without a request', async () => {
		__setT1SessionForTests(true);
		render(<ReauthOverlay />);
		await fill('', '');
		await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('succeeds on 204 and reloads into a normal boot', async () => {
		__setT1SessionForTests(true);
		fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
		// jsdom reports the reload as "not implemented" on the console.
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		await expect(useReauthStore.getState().signIn('ada', 'correct horse')).resolves.toBe(true);
		expect(String(err.mock.calls[0]?.[0])).toContain('navigation');
		err.mockRestore();
		expect(useReauthStore.getState().errorMsg).toBeNull();
	});

	it('prefills the name of a session that ended mid-use', () => {
		__setT1SessionForTests(true, {
			principal_id: '01890a5d-ac96-774b-bcce-b302099a8057',
			username: 'ada',
			is_admin: false,
		});
		render(<ReauthOverlay />);
		expect(screen.getByText('Sign in again')).toBeTruthy();
		expect((screen.getByLabelText('Username') as HTMLInputElement).value).toBe('ada');
	});
});

describe('ReauthOverlay under T0', () => {
	const connect = (token: string) => {
		fireEvent.change(screen.getByLabelText('Access token'), { target: { value: token } });
		fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
	};
	const answer = (body: unknown, status = 200) =>
		fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));

	it('asks for the token, and says why when an old one stopped working', () => {
		render(<ReauthOverlay />);
		expect(screen.getByRole('heading', { name: 'Connect again' })).toBeTruthy();
		expect(screen.getByText(/no longer works/)).toBeTruthy();
		expect(screen.queryByLabelText('Username')).toBeNull();
	});

	it('tells a token that was refused from a server that failed', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		useReauthStore.setState({ reason: 'first-visit' });
		render(<ReauthOverlay />);
		expect(screen.getByRole('heading', { name: 'Connect to Ikenga' })).toBeTruthy();
		answer({ ok: false }, 401);
		connect('old');
		expect((await screen.findByRole('alert')).textContent).toBe('That token wasn’t accepted.');
		answer({}, 503);
		connect('good');
		await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/HTTP 503/));
		fetchMock.mockRejectedValueOnce(new TypeError('x'));
		connect('good');
		await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Couldn’t reach/));
		expect(sessionStorage.getItem('ikenga_auth_token')).toBeNull();
	});

	it('a good token gets in while the app lock is on; any other refusal does not', async () => {
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		answer({ ok: false, error: 'unauthenticated: no access context' });
		await expect(useReauthStore.getState().reconnect('t')).resolves.toBe(false);
		expect(sessionStorage.getItem('ikenga_auth_token')).toBeNull();
		answer({ ok: false, error: 'Account is locked. Unlock first.' });
		await expect(useReauthStore.getState().reconnect(' t ')).resolves.toBe(true);
		expect(sessionStorage.getItem('ikenga_auth_token')).toBe('t');
		sessionStorage.clear();
		err.mockRestore();
	});

	it('goes to pairing and back, and checks the code before leaving', () => {
		render(<ReauthOverlay />);
		fireEvent.click(screen.getByRole('button', { name: 'Pair with a code instead' }));
		fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'nope' } });
		fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
		expect(screen.getByRole('alert').textContent).toMatch(/6 letters and numbers/);
		fireEvent.click(screen.getByRole('button', { name: 'Use the access token instead' }));
		expect(screen.getByLabelText('Access token')).toBeTruthy();
	});
});
