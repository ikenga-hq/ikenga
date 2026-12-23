import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	remote: false,
	broken: false,
	now: { choice: 'stay', canChoose: true },
	clear: vi.fn(),
	choose: vi.fn(),
}));
vi.mock('@/lib/tauri-cmd', async (o) => ({
	...(await o<object>()),
	isRemoteWebSession: () => h.remote,
	pkgWebviewSignIn: async () => {
		if (h.broken) throw new Error('expected value at line 1');
		return h.now;
	},
	pkgWebviewSignInStartOver: async () => {
		h.broken = false;
	},
	pkgWebviewSignInChoose: h.choose,
	pkgWebviewClearSession: h.clear,
}));
vi.mock('./pane-views', () => ({
	useWebviewRoute: () => ({ pkg_id: 'com.x.portal', kind: 'webview' }),
}));

import { SignInMenu } from './sign-in-menu';

beforeEach(() => {
	h.remote = false;
	h.now = { choice: 'stay', canChoose: true };
	h.clear.mockReset().mockResolvedValue(undefined);
	h.choose.mockReset().mockImplementation(async (_, choice) => {
		h.now = { ...h.now, choice };
	});
});
afterEach(cleanup);

const show = () =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<SignInMenu view={{ kind: 'route', path: '/pkg/com.x.portal/' } as never} paneId="p1" />
		</QueryClientProvider>
	);
const open = async () => {
	show();
	const user = userEvent.setup();
	await user.click(screen.getByRole('button', { name: 'Sign-in for this page' }));
	await screen.findAllByText(/signed in/i);
	return user;
};

it('isn’t there in a browser', () => {
	h.remote = true;
	expect(show().container.firstChild).toBeNull();
});

it('shows what is chosen, and keeps another choice', async () => {
	const user = await open();
	const out = screen.getByRole('radio', { name: 'Sign out when Ikenga closes' });
	expect(screen.getByRole<HTMLInputElement>('radio', { name: /^Stay signed in/ }).checked).toBe(
		true
	);
	await user.click(out);
	expect(h.choose).toHaveBeenCalledWith('com.x.portal', 'out-on-close');
	await waitFor(() => expect((out as HTMLInputElement).checked).toBe(true));
});

it('a choice that wasn’t kept isn’t shown as chosen', async () => {
	h.choose.mockRejectedValue(new Error('disk full'));
	const user = await open();
	await user.click(screen.getByRole('radio', { name: /^Ask each time/ }));
	expect((await screen.findByRole('alert')).textContent).toMatch(/wasn’t kept: disk full/);
	expect(screen.getByRole<HTMLInputElement>('radio', { name: /^Stay signed in/ }).checked).toBe(
		true
	);
});

it('signs out now, and says when it couldn’t', async () => {
	h.clear.mockRejectedValueOnce(new Error('it is still there'));
	const user = await open();
	await user.click(screen.getByRole('button', { name: 'Sign out now' }));
	expect((await screen.findByRole('alert')).textContent).toBe(
		'You are still signed in: it is still there'
	);
	await user.click(screen.getByRole('button', { name: 'Sign out now' }));
	await waitFor(() => expect(screen.queryByText('Sign-in for this page')).toBeNull());
	expect(h.clear).toHaveBeenLastCalledWith('com.x.portal', 'p1');
});

it('offers no choice where there is none, and says what is true', async () => {
	h.now = { choice: 'stay', canChoose: false };
	await open();
	expect(screen.queryAllByRole('radio')).toEqual([]);
	expect(screen.getByText('Stays signed in until you sign out.')).toBeTruthy();
});

it('starts on what is chosen, so a second Enter signs nobody out', async () => {
	h.now = { choice: 'ask', canChoose: true };
	show();
	screen.getByRole('button', { name: 'Sign-in for this page' }).focus();
	const user = userEvent.setup();
	await user.keyboard('{Enter}{Enter}');
	await waitFor(() =>
		expect(document.activeElement).toBe(screen.getByRole('radio', { name: /^Ask each time/ }))
	);
	await user.keyboard('{Enter}');
	expect(h.clear).not.toHaveBeenCalled();
});

it('choices that can’t be read can be set again', async () => {
	h.broken = true;
	show();
	const user = userEvent.setup();
	await user.click(screen.getByRole('button', { name: 'Sign-in for this page' }));
	expect((await screen.findByRole('alert')).textContent).toMatch(
		/couldn’t be read.*every page stays signed in until you choose otherwise/
	);
	expect(screen.queryAllByRole('radio')).toEqual([]);
	await user.click(screen.getByRole('button', { name: 'Set the choices again' }));
	await waitFor(() => expect(screen.getAllByRole('radio')).toHaveLength(3));
	expect(screen.queryByRole('alert')).toBeNull();
});

it('leaves all of it to the person', async () => {
	await open();
	for (const el of [...screen.getAllByRole('radio'), screen.getByText('Sign out now')]) {
		expect(el.closest('[data-person-only]')).not.toBeNull();
	}
});
