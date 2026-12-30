// Settings › Access: what each agent and package can use and why, from names
// only; what couldn't be read is never shown as "no".

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType, ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { AccessOverview, KeyLastUse } from '@/lib/access/client';

const h = vi.hoisted(() => ({
	browser: false,
	overview: vi.fn(),
	log: vi.fn(),
	unlock: vi.fn(),
	engines: vi.fn(async (): Promise<unknown[]> => []),
}));

vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	accessOverview: h.overview,
	accessKeyLog: h.log,
}));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	detectAgents: h.engines,
	supabaseConfigGet: vi.fn(async () => null),
}));
vi.mock('@/lib/transport', async (orig) => ({
	...(await orig<typeof import('@/lib/transport')>()),
	isBrowserHost: () => h.browser,
}));
vi.mock('@/shell/secrets/unlock-sheet', () => ({ useUnlockSheet: () => ({ open: h.unlock }) }));
vi.mock('@tanstack/react-router', async (orig) => ({
	...(await orig<typeof import('@tanstack/react-router')>()),
	Link: ({
		children,
		to,
		search,
	}: {
		children: ReactNode;
		to: string;
		search?: Record<string, string>;
	}) => <a href={search ? `${to}?${new URLSearchParams(search)}` : to}>{children}</a>,
}));

import { Route } from './access';

const MAIL = 'com.example.mail';
const resend = { name: 'RESEND_API_KEY', scope: 'workspace' as const, scopeId: null };
const FACTS: AccessOverview = {
	keys: [resend],
	locked: false,
	packages: [
		{
			id: MAIL,
			name: 'Mail',
			projectId: null,
			asks: [{ key: 'RESEND_API_KEY', way: 'call', state: 'can', from: resend }],
			mentions: [],
		},
		{
			id: 'com.example.pay',
			name: 'Pay',
			projectId: null,
			asks: [{ key: 'STRIPE_SECRET_KEY', way: 'page', state: 'missing', from: null }],
			mentions: [],
		},
		{ id: 'com.example.clock', name: 'Clock', projectId: null, asks: [], mentions: [] },
	],
	unread: [],
	agents: [{ name: 'lead', projects: 2 }],
};
const used = (over: Partial<KeyLastUse> = {}): KeyLastUse => ({
	key: 'RESEND_API_KEY',
	scope: 'workspace',
	scopeId: null,
	package: MAIL,
	atMs: Date.now() - 5 * 60_000,
	...over,
});
const entry = {
	seq: 7,
	atMs: Date.now(),
	kind: 'key.used',
	category: 'access',
	via: 'operator',
	target: 'RESEND_API_KEY',
	detail: { scope: 'workspace', how: 'call', package: MAIL, site: 'api.example.com' },
};

function mount() {
	const Page = Route.options.component as ComponentType;
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<Page />
		</QueryClientProvider>
	);
}
const grid = () => screen.findByRole('grid', { name: 'Who can use what' });

beforeEach(() => {
	h.browser = false;
	h.overview.mockReset().mockResolvedValue(FACTS);
	h.log.mockReset().mockResolvedValue({ rows: [entry], nextBefore: null, last: [used()] });
	h.unlock.mockReset();
	h.engines.mockReset().mockResolvedValue([
		{ id: 'claude-code', display: 'Claude Code', authed: true, auth_hint: null },
		{ id: 'codex', display: 'Codex', authed: false, auth_hint: 'Run it once to sign in' },
		{ id: 'pi', display: 'Pi', authed: null, auth_hint: null },
	]);
});
afterEach(cleanup);

it('shows what each one can use, and why, with the package’s last use', async () => {
	mount();
	const table = await grid();
	const cells = within(table)
		.getAllByRole('button')
		.map((b) => b.getAttribute('aria-label'));
	expect(cells).toEqual([
		'You, Resend: Can use',
		'You, Stripe: No',
		'@lead, Resend: Can use',
		'@lead, Stripe: No',
		'Mail, Resend: Can use',
		'Mail, Stripe: No',
		'Pay, Resend: No',
		'Pay, Stripe: Key missing',
	]);
	await userEvent.click(within(table).getByRole('button', { name: 'Mail, Resend: Can use' }));
	const panel = await screen.findByRole('dialog', { name: 'Mail and Resend' });
	expect(panel.textContent).toContain('RESEND_API_KEY');
	expect(panel.textContent).toContain('Ikenga adds it to the package’s web requests');
	expect(panel.textContent).toContain('For every project');
	expect(await within(panel).findByText('Last used by this package 5 minutes ago')).toBeTruthy();
	expect(screen.getByText(/Packages that ask for no key: Clock/)).toBeTruthy();
});

it('is worked from the keyboard, and Escape goes back to the square', async () => {
	mount();
	const table = await grid();
	const at = (name: string) => within(table).getByRole('button', { name });
	// One stop for Tab.
	expect(
		within(table)
			.getAllByRole('button')
			.filter((b) => b.tabIndex === 0)
	).toHaveLength(1);
	at('You, Resend: Can use').focus();
	await userEvent.keyboard('{ArrowUp}{ArrowLeft}');
	expect(document.activeElement).toBe(at('You, Resend: Can use'));
	await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{End}');
	const square = at('Pay, Stripe: Key missing');
	expect(document.activeElement).toBe(square);
	expect(square.tabIndex).toBe(0);
	await userEvent.keyboard('{Enter}');
	expect((await screen.findByRole('dialog', { name: 'Pay and Stripe' })).textContent).toContain(
		'No key is saved where Ikenga looks for it.'
	);
	await userEvent.keyboard('{Escape}');
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	await waitFor(() => expect(document.activeElement).toBe(square));
});

it('lists the same answers by service for a narrow page', async () => {
	mount();
	const list = await screen.findByTestId('access-by-service');
	const resendPart = within(list).getByRole('region', { name: 'Resend' });
	expect(within(resendPart).getAllByRole('button')).toHaveLength(3);
	expect(within(resendPart).queryByText('Pay')).toBeNull();
});

it('says who is signed in, and never "not signed in" when it can’t tell', async () => {
	mount();
	expect(await screen.findByText('Signed in')).toBeTruthy();
	expect(screen.getByText('Not signed in')).toBeTruthy();
	expect(screen.getByText('Can’t tell')).toBeTruthy();
});

it('keeps the names while the secrets are locked, and offers to unlock', async () => {
	h.overview.mockResolvedValue({ ...FACTS, locked: true });
	mount();
	await userEvent.click(await screen.findByRole('button', { name: 'Unlock' }));
	expect(h.unlock).toHaveBeenCalledWith('unlock');
	expect(screen.getByText('Locked')).toBeTruthy();
	expect(screen.getByText('RESEND_API_KEY')).toBeTruthy();
});

it('names the package in the log, and leads to all key entries', async () => {
	mount();
	const what = await screen.findByText('Added RESEND_API_KEY to a request to api.example.com');
	await waitFor(() => expect(what.parentElement?.textContent).toContain('Mail'));
	expect(screen.getByRole('link', { name: 'See all in the audit log' }).getAttribute('href')).toBe(
		'/settings/audit?kind=keys'
	);
});

it('a log that can’t be read doesn’t read as "never used"', async () => {
	h.log.mockRejectedValue('store_unavailable: no store');
	mount();
	await grid();
	expect(await screen.findByText('Couldn’t read when keys were used')).toBeTruthy();
	expect(screen.queryByText('No use recorded yet')).toBeNull();
	expect(screen.queryByText('Nothing recorded yet')).toBeNull();
});

it('says so when it couldn’t read the packages, and shows no grid', async () => {
	h.overview.mockRejectedValue(new Error('no such table'));
	mount();
	expect(
		await screen.findByText('Couldn’t read what your agents and packages can use')
	).toBeTruthy();
	expect(screen.queryByRole('grid')).toBeNull();
	expect(screen.queryByText('No keys yet')).toBeNull();
});

it('starts with a way to Services when nothing is saved', async () => {
	h.overview.mockResolvedValue({ ...FACTS, keys: [], packages: [], agents: [] });
	mount();
	expect(await screen.findByText('No keys yet')).toBeTruthy();
	expect(screen.getByRole('link', { name: 'Set up a service' }).getAttribute('href')).toBe(
		'/settings/services'
	);
});

it('in a browser says that it isn’t here yet, and asks for nothing', () => {
	h.browser = true;
	mount();
	expect(screen.getByText('Access isn’t here yet')).toBeTruthy();
	expect(h.overview).not.toHaveBeenCalled();
	expect(h.log).not.toHaveBeenCalled();
});
