// Settings › Access: what each agent and package can use and why, from names
// only; what couldn't be read is never shown as "no".

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccessOverview, KeyLastUse, ServerAccess } from '@/lib/access/client';
import { queryClient } from '@/lib/query-client';
import type { Services } from '@/lib/tauri-cmd';

const h = vi.hoisted(() => ({
	browser: false,
	overview: vi.fn(),
	log: vi.fn(),
	unlock: vi.fn(),
	engines: vi.fn(async (): Promise<unknown[]> => []),
	services: vi.fn(),
	search: {} as { service?: string },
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
	services: h.services,
	listen: async () => () => {},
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
	useSearch: ({ select }: { select: (s: { service?: string }) => unknown }) => select(h.search),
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
const NO_SERVICES: Services = {
	available: false,
	can_manage: false,
	key: null,
	me: null,
	grants: [],
	always: [],
	people: [],
	agents: [],
	asks: [],
};
const grid = () => screen.findByRole('grid', { name: 'Who can use what' });

beforeEach(() => {
	h.browser = false;
	h.overview.mockReset().mockResolvedValue(FACTS);
	h.log.mockReset().mockResolvedValue({ rows: [entry], nextBefore: null, last: [used()] });
	h.unlock.mockReset();
	h.search = {};
	queryClient.clear();
	h.services.mockReset().mockResolvedValue(NO_SERVICES);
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

it('in a browser on a computer of one’s own says where to look', async () => {
	h.browser = true;
	h.overview.mockRejectedValue('requires_t1: who can use which key is shown in the app');
	mount();
	expect(await screen.findByText('Access isn’t here yet')).toBeTruthy();
	expect(h.log).not.toHaveBeenCalled();
});

describe('on a server with accounts', () => {
	const NED = '01890a5d-ac96-774b-bcce-b302099a8057';
	const MAYA = '01890a5d-ac96-774b-bcce-b302099a8058';
	const TUNDE = '01890a5d-ac96-774b-bcce-b302099a8059';
	const account = (name: string) => ({ name, scope: 'account' as const, scopeId: null });
	const SERVER: ServerAccess = {
		server: true,
		view: 'all',
		keys: [
			{ name: 'OPENAI_API_KEY', reach: 'everyone', personId: null },
			{ name: 'RESEND_API_KEY', reach: 'account', personId: MAYA },
		],
		ownKeys: [{ name: 'GITHUB_TOKEN', scope: 'workspace', scopeId: null }],
		people: [
			{
				id: NED,
				name: 'ned',
				me: true,
				disabled: false,
				agents: [{ name: 'lead', projects: 2 }],
				agentsSeenAt: Date.now(),
				restartNeeded: false,
				packages: [
					{
						id: 'com.example.pay',
						name: 'Pay',
						projectId: null,
						asks: [{ key: 'STRIPE_SECRET_KEY', way: 'start', state: 'missing', from: null }],
						mentions: [],
					},
				],
			},
			{
				id: MAYA,
				name: 'maya',
				me: false,
				disabled: false,
				agents: [{ name: 'writer', projects: 1 }],
				agentsSeenAt: Date.now() - 3 * 86_400_000,
				restartNeeded: true,
				packages: null,
			},
			{
				id: TUNDE,
				name: 'tunde',
				me: false,
				disabled: false,
				agents: [],
				agentsSeenAt: null,
				restartNeeded: false,
				packages: null,
			},
		],
		unreadable: [{ reach: 'account', personId: TUNDE }],
	};
	const given: KeyLastUse = {
		key: 'RESEND_API_KEY',
		scope: 'account',
		scopeId: null,
		package: null,
		personId: MAYA,
		atMs: Date.now() - 5 * 60_000,
	};
	beforeEach(() => {
		h.browser = true;
		h.overview.mockResolvedValue(SERVER);
		h.log.mockResolvedValue({
			rows: [
				{
					...entry,
					subjectName: 'maya',
					detail: { scope: 'account', how: 'start' },
				},
			],
			nextBefore: null,
			last: [given],
		});
	});
	const answers = async (service: string) =>
		within(await grid())
			.getAllByRole('button')
			.map((b) => b.getAttribute('aria-label') ?? '')
			.filter((l) => l.includes(`, ${service}: `));

	it('shows people with their agents, and what reaches which of them', async () => {
		mount();
		// Set for everyone: people, and no agent. What couldn't be read isn't "no".
		expect(await answers('OpenAI')).toEqual([
			'You, OpenAI: Can use',
			'@lead, OpenAI: No key',
			'maya, OpenAI: Can use',
			'@writer, OpenAI: No key',
			'tunde, OpenAI: Can use',
			'Pay, OpenAI: No key',
		]);
		expect(await answers('Resend')).toEqual([
			'You, Resend: No key',
			'@lead, Resend: No key',
			'maya, Resend: Can use',
			'@writer, Resend: Can use',
			'tunde, Resend: Can’t tell',
			'Pay, Resend: No key',
		]);
		expect(await answers('Stripe')).toContain('Pay, Stripe: Key missing');
		expect(screen.getAllByText('No agents seen yet').length).toBeGreaterThan(0);
		expect(screen.getAllByText('Agent, seen 3 days ago').length).toBeGreaterThan(0);
	});

	it('says why, when a key was last given out, and what waits for a restart', async () => {
		mount();
		const table = await grid();
		await userEvent.click(within(table).getByRole('button', { name: 'maya, Resend: Can use' }));
		const panel = await screen.findByRole('dialog', { name: 'maya and Resend' });
		expect(panel.textContent).toContain('Set for maya on the server');
		expect(panel.textContent).toContain('after their Ikenga restarts');
		await waitFor(() => expect(panel.textContent).toContain('Last given out 5 minutes ago'));
		await userEvent.keyboard('{Escape}');
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(screen.getByText(/maya will have them when their Ikenga restarts/)).toBeTruthy();
		expect(
			await screen.findByText('Gave RESEND_API_KEY to maya’s Ikenga when it started')
		).toBeTruthy();
	});

	it('leads to GitHub, and says who can use it', async () => {
		h.services.mockResolvedValue({
			...NO_SERVICES,
			available: true,
			can_manage: true,
			key: { state: 'working', state_at: Date.now(), account: 'kola', last4: 'Qx7A' },
			grants: [
				{
					scope: 'agent',
					subject_id: 'm/w',
					person_id: 'm',
					name: '@writer',
					given_at: Date.now(),
					person_level: 'use',
					week: { used: 0, asked: 0, refused: 0 },
					last_used_at: null,
					ended: false,
					level: 'look',
					repos: null,
					ends_at: null,
					ask_before_deleting: false,
				},
			],
			asks: [
				{ id: '1', state: 'waiting', can_answer: true },
				{ id: '2', state: 'denied', can_answer: true },
			],
		});
		const view = mount();
		const card = await waitFor(() => {
			const el = document.querySelector<HTMLElement>('[data-setting="access-github"]');
			expect(el?.textContent).toContain('You, 0 other people and 1 agent can use it.');
			return el as HTMLElement;
		});
		expect(card.textContent).toContain('1 waiting for you');
		expect(within(card).getByRole('link', { name: 'Open GitHub' }).getAttribute('href')).toBe(
			'/settings/access?service=github'
		);
		view.unmount();
		h.search = { service: 'github' };
		mount();
		expect(await screen.findByRole('heading', { name: 'GitHub' })).toBeTruthy();
		expect(screen.queryByRole('grid', { name: 'Who can use what' })).toBeNull();
	});

	it('tells an administrator that nobody’s own keys are here, and hints at none', async () => {
		mount();
		expect(await screen.findByText('Own keys aren’t shown')).toBeTruthy();
		const table = await grid();
		await userEvent.click(within(table).getByRole('button', { name: 'maya, GitHub: No key' }));
		const panel = await screen.findByRole('dialog', { name: 'maya and GitHub' });
		expect(panel.textContent).toContain('No key of this service is set for maya on the server.');
	});

	it('tells anyone else what administrators see of theirs', async () => {
		h.overview.mockResolvedValue({
			...SERVER,
			view: 'own',
			keys: [SERVER.keys[0], { name: 'RESEND_API_KEY', reach: 'account', personId: NED }],
			ownKeys: null,
			people: [
				{
					...SERVER.people[0],
					packages: [
						{
							id: MAIL,
							name: 'Mail',
							projectId: null,
							asks: [
								{
									key: 'RESEND_API_KEY',
									way: 'start',
									state: 'can',
									from: account('RESEND_API_KEY'),
								},
							],
							mentions: [],
						},
					],
				},
			],
			unreadable: [],
		} satisfies ServerAccess);
		mount();
		expect(await screen.findByText('What administrators see of yours')).toBeTruthy();
		expect(screen.getByText(/Your own keys can’t be listed now/)).toBeTruthy();
		expect(await answers('Resend')).toEqual([
			'You, Resend: Can use',
			'@lead, Resend: Can use',
			'Mail, Resend: Can use',
		]);
		await userEvent.click(
			within(await grid()).getByRole('button', { name: 'Mail, Resend: Can use' })
		);
		const panel = await screen.findByRole('dialog', { name: 'Mail and Resend' });
		expect(panel.textContent).toContain('Set for you on the server');
	});

	it('says so when the server doesn’t answer', async () => {
		h.overview.mockRejectedValue('store_unavailable: no store');
		mount();
		expect(
			await screen.findByText('Couldn’t read who can use what', {}, { timeout: 4000 })
		).toBeTruthy();
		expect(screen.queryByRole('grid')).toBeNull();
	});
});
