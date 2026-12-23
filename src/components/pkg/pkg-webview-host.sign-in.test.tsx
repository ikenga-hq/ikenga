// A page isn't made before the person has said whether to stay signed in.

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ create: vi.fn(), answer: vi.fn(), startOver: vi.fn() }));
vi.mock('@/lib/tauri-cmd', async (o) => ({
	...(await o<object>()),
	pkgWebviewCreate: h.create,
	pkgWebviewDestroy: async () => {},
	pkgWebviewSetRect: async () => {},
	pkgWebviewSignInAnswer: h.answer,
	pkgWebviewSignInStartOver: h.startOver,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.stubGlobal(
	'ResizeObserver',
	class {
		observe() {}
		disconnect() {}
	}
);

import { PkgWebviewHost } from './pkg-webview-host';

const MADE = { webviewLabel: 'x', waits: null };
const waits = (w: object) => ({ webviewLabel: null, waits: w });
let answered = false;

beforeEach(() => {
	answered = false;
	h.answer.mockReset().mockImplementation(async () => {
		answered = true;
	});
	h.create.mockReset().mockImplementation(async () => (answered ? MADE : waits({ kind: 'ask' })));
});
afterEach(cleanup);

const pane = (id: string) => (
	<PkgWebviewHost key={id} pkgId="com.x.portal" paneId={id} source="https://a.b/" />
);

it.each([
	['Stay signed in', true],
	['Sign out', false],
])('asks, and "%s" makes the page', async (name, stay) => {
	render(pane('p1'));
	await screen.findByText('Stay signed in to this page?');
	expect(screen.queryByText(/Mounting/)).toBeNull();
	await userEvent.click(screen.getByRole('button', { name }));
	expect(h.answer).toHaveBeenCalledWith('com.x.portal', stay);
	await waitFor(() => expect(h.create).toHaveBeenCalledTimes(2));
	expect(screen.queryByText(/Stay signed in/)).toBeNull();
});

it('one answer is enough for every pane that asks', async () => {
	render([pane('p1'), pane('p2')]);
	await waitFor(() => expect(screen.getAllByText('Stay signed in to this page?')).toHaveLength(2));
	await userEvent.click(screen.getAllByRole('button', { name: 'Sign out' })[0] as HTMLElement);
	await waitFor(() => expect(screen.queryByText('Stay signed in to this page?')).toBeNull());
	expect(h.answer).toHaveBeenCalledTimes(1);
});

it('an answer that failed leaves the question', async () => {
	h.answer.mockRejectedValue(new Error('in use'));
	render(pane('p1'));
	await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
	expect((await screen.findByRole('alert')).textContent).toBe('That didn’t work: in use');
	expect(h.create).toHaveBeenCalledTimes(1);
});

it('says when you couldn’t be signed out, and doesn’t open it by itself', async () => {
	h.create.mockResolvedValue(waits({ kind: 'not-signed-out', why: 'delete /x: denied' }));
	render(pane('p1'));
	const said = await screen.findByRole('region', { name: 'Sign-in for this page' });
	expect(said.textContent).toContain('delete /x: denied');
	await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
	await waitFor(() => expect(h.create).toHaveBeenCalledTimes(2));
	expect(h.answer).not.toHaveBeenCalled();
	await act(async () => {});
	h.create.mockResolvedValue(MADE);
	await userEvent.click(await screen.findByRole('button', { name: 'Open it as it is' }));
	expect(h.answer).toHaveBeenCalledWith('com.x.portal', true);
});

it('choices that can’t be read: says so, and setting them again serves every package', async () => {
	h.create.mockResolvedValue(waits({ kind: 'unreadable', why: 'line 1' }));
	h.startOver.mockImplementation(async () => {
		h.create.mockResolvedValue(MADE);
	});
	render([
		pane('p1'),
		<PkgWebviewHost key="o" pkgId="com.x.other" paneId="p2" source="https://c.d/" />,
	]);
	await waitFor(() =>
		expect(screen.getAllByText('Your sign-in choices couldn’t be read')).toHaveLength(2)
	);
	expect(screen.queryByText(/You chose to be signed out/)).toBeNull();
	await userEvent.click(
		screen.getAllByRole('button', { name: 'Set the choices again' })[0] as HTMLElement
	);
	await waitFor(() => expect(screen.queryByText(/couldn’t be read/)).toBeNull());
	expect(h.answer).not.toHaveBeenCalled();
});
