// Settings › Access › one agent: what it can use, stopping all of it, and what
// each of the owner, its person and a computer of one's own sees. And the list
// it is opened from.

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type {
	AccessAgent,
	AccessAgents,
	AiAccounts,
	ServiceGranted,
	Services,
	SpendingOverview,
} from '@/lib/tauri-cmd';

const cmd = vi.hoisted(() => ({
	accessAgents: vi.fn(),
	accessAgentStop: vi.fn(),
	accessAgentAllow: vi.fn(),
	aiAccounts: vi.fn(),
	services: vi.fn(),
	serviceGive: vi.fn(),
	serviceEnd: vi.fn(),
	serviceAlwaysEnd: vi.fn(),
	spendingOverview: vi.fn(),
	spendingSetLimit: vi.fn(),
}));
const accessOverview = vi.hoisted(() => vi.fn());
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	...cmd,
	listen: async () => () => {},
}));
vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	accessOverview,
}));
vi.mock('@tanstack/react-router', async () => (await import('../people/test-router')).linkOnly);

import { QueryClientProvider } from '@tanstack/react-query';

import { installPersonOnly } from '@/lib/person-only';
import { queryClient } from '@/lib/query-client';

import { AgentsCard } from './card';
import { AgentPage } from './page';

// Made up.
const NOW = Date.now();
const WEB = 'kola-studio/kola-web';
const agent = (id: string, name: string, over: Partial<AccessAgent> = {}): AccessAgent => ({
	id,
	name,
	person_id: id.split('/')[0]!,
	person: 'Tobi',
	mine: false,
	stopped: null,
	...over,
});
const SCOUT = agent('tobi/scout', '@scout');
const STOPPED: AccessAgent = {
	...SCOUT,
	stopped: { at: NOW - 3_600_000, by: 'Ada', by_me: true, can_allow: true },
};
const AGENTS: AccessAgents = {
	available: true,
	agents: [agent('ada/lead', '@lead', { person: 'Ada', mine: true }), SCOUT],
};
const GRANT = {
	scope: 'agent',
	subject_id: 'tobi/scout',
	person_id: 'tobi',
	name: '@scout',
	given_at: NOW - 86_400_000,
	person_level: 'ask',
	week: { used: 12, asked: 0, refused: 1 },
	last_used_at: NOW - 60_000,
	ended: false,
	level: 'use',
	repos: [WEB],
	ends_at: null,
	ask_before_deleting: false,
} as ServiceGranted;
const SERVICES: Services = {
	available: true,
	can_manage: true,
	key: {
		state: 'working',
		state_at: NOW,
		account: 'kola-bot',
		last4: 'Qx7A',
		added_at: NOW,
		added_by: 'Ada',
		tested_at: NOW,
	},
	me: { level: 'use', repos: null, ends_at: null, ask_before_deleting: false },
	grants: [GRANT, { ...GRANT, subject_id: 'ada/lead', person_id: 'ada', name: '@lead' }],
	always: [
		{
			scope: 'agent',
			subject_id: 'tobi/scout',
			name: '@scout',
			words: 'close issues',
			repo: WEB,
			action: 'issue.close',
		},
		{
			scope: 'agent',
			subject_id: 'ada/lead',
			name: '@lead',
			words: 'delete branches',
			repo: WEB,
			action: 'branch.delete',
		},
	],
	people: [
		{ id: 'ada', name: 'Ada', owner: true },
		{ id: 'tobi', name: 'Tobi', owner: false },
	],
	agents: [
		{ id: 'ada/lead', name: '@lead', person_id: 'ada' },
		{ id: 'tobi/scout', name: '@scout', person_id: 'tobi' },
	],
	asks: [],
};
const shared = (name: string, last4: string, agents: string[] | null) => ({
	name,
	last4,
	added_at: NOW,
	tested_at: NOW,
	state: 'working',
	state_at: NOW,
	use: agents ? { kind: 'chosen', people: [], agents } : { kind: 'everyone' },
});
const own = { default: 'own', may_use_shared: true };
const ACCOUNTS = {
	available: true,
	can_manage: true,
	providers: {
		anthropic: { shared: shared('Studio key', '4kQ2', null), me: own },
		openai: { shared: shared('Codex key', '9aB1', ['ada/lead']), me: own },
		openrouter: { shared: null, me: own },
	},
	people: [],
	agents: [],
} as unknown as AiAccounts;
const SPENDING: SpendingOverview = {
	month: '2026-12',
	month_ends_at: NOW + 86_400_000,
	now: NOW,
	can_manage: true,
	me: 'ada',
	defaults: { person_usd: null, agent_usd: 25 },
	total_usd: 21,
	people: [],
	agents: [
		{
			id: 'tobi/scout',
			name: '@scout',
			person_id: 'tobi',
			spent_usd: 21.3,
			unpriced_runs: 2,
			limit_usd: 25,
			limit_source: 'default',
			extra_usd: 0,
			state: 'near',
		},
	],
	providers: [],
	own_sign_in_usd: 0,
	requests: [],
};
const SERVER = {
	server: true,
	view: 'all',
	keys: [
		{ name: 'RESEND_API_KEY', reach: 'account', personId: 'tobi' },
		{ name: 'STRIPE_SECRET_KEY', reach: 'account', personId: 'ada' },
		{ name: 'OPENAI_API_KEY', reach: 'everyone', personId: null },
	],
	ownKeys: [],
	unreadable: [],
	people: [],
};

beforeEach(() => {
	queryClient.clear();
	for (const f of Object.values(cmd)) f.mockReset();
	cmd.accessAgents.mockResolvedValue(AGENTS);
	cmd.services.mockResolvedValue(SERVICES);
	cmd.aiAccounts.mockResolvedValue(ACCOUNTS);
	cmd.spendingOverview.mockResolvedValue(SPENDING);
	accessOverview.mockReset().mockResolvedValue(SERVER);
});
afterEach(cleanup);

const page = (id = 'tobi/scout') =>
	render(
		<QueryClientProvider client={queryClient}>
			<AgentPage id={id} />
		</QueryClientProvider>
	);
const list = () =>
	render(
		<QueryClientProvider client={queryClient}>
			<AgentsCard />
		</QueryClientProvider>
	);

const press = (name: string, at: Pick<typeof screen, 'getByRole'> = screen) =>
	userEvent.click(at.getByRole('button', { name }));

it('shows the owner all one agent can use, and nothing of the others', async () => {
	page();
	expect(await screen.findByRole('heading', { name: '@scout' })).toBeTruthy();
	expect(screen.getByText('Works for Tobi')).toBeTruthy();
	const text = () => document.body.textContent!;
	await waitFor(() => expect(text()).toContain('Last 7 days'));
	// It was given more than its person has.
	expect(text()).toContain('because Tobi has no more');
	expect(await screen.findByText('The shared Claude key')).toBeTruthy();
	expect(text()).toContain('Everyone may use it, agents too.');
	expect(text()).toContain('It wasn’t chosen for this agent');
	expect(await screen.findByText('RESEND_API_KEY')).toBeTruthy();
	expect(text()).not.toContain('STRIPE_SECRET_KEY');
	expect(text()).toContain('$21.30 of $25');
	expect(text()).toContain('2 runs');
	expect(text()).toContain('close issues');
	expect(text()).not.toContain('delete branches');
	expect(screen.getByRole('link', { name: 'All of Access' }).getAttribute('href')).toBe(
		'/settings/access?'
	);
});

it('stops all of it once a person confirms, saying what goes on', async () => {
	cmd.accessAgentStop.mockResolvedValue({ ...AGENTS, agents: [AGENTS.agents[0], STOPPED] });
	page();
	await screen.findByRole('heading', { name: '@scout' });
	await waitFor(() => expect(cmd.services).toHaveBeenCalled());
	await press('Stop all access');
	const dialog = within(await screen.findByRole('dialog', { name: /Stop all of @scout/ }));
	expect(dialog.getByText(/on Tobi’s own sign-in, that isn’t cut off/)).toBeTruthy();
	expect(cmd.accessAgentStop).not.toHaveBeenCalled();
	cmd.accessAgents.mockResolvedValue({ ...AGENTS, agents: [AGENTS.agents[0], STOPPED] });
	await press('Stop all access', dialog);
	expect(cmd.accessAgentStop).toHaveBeenCalledWith('tobi/scout');
	expect(await screen.findByText('All of @scout’s access is stopped')).toBeTruthy();
	expect(screen.queryByRole('dialog')).toBeNull();
	expect(screen.getByText(/Stopped by you 1 hour ago/)).toBeTruthy();
	// What it was given is still there to see.
	expect(screen.getByText(/12/)).toBeTruthy();

	cmd.accessAgentAllow.mockResolvedValue(AGENTS);
	cmd.accessAgents.mockResolvedValue(AGENTS);
	await press('Allow it again');
	expect(cmd.accessAgentAllow).toHaveBeenCalledWith('tobi/scout');
	expect(await screen.findByRole('button', { name: 'Stop all access' })).toBeTruthy();
});

it('takes a stop and an allow from a person’s own press only', async () => {
	const off = installPersonOnly();
	const click = (name: string, at: Pick<typeof screen, 'getByRole'> = screen) =>
		act(async () => at.getByRole('button', { name }).click());
	const { unmount } = page();
	await screen.findByRole('heading', { name: '@scout' });
	await click('Stop all access');
	const dialog = within(await screen.findByRole('dialog'));
	await click('Stop all access', dialog);
	expect(cmd.accessAgentStop).not.toHaveBeenCalled();
	unmount();
	queryClient.clear();
	cmd.accessAgents.mockResolvedValue({ available: true, agents: [STOPPED] });
	page();
	await screen.findByText('All of @scout’s access is stopped');
	await click('Allow it again');
	expect(cmd.accessAgentAllow).not.toHaveBeenCalled();
	off();
});

it('keeps the dialog open with the reason when it couldn’t be stopped', async () => {
	cmd.accessAgentStop.mockRejectedValue(new Error('conflict: The list is being saved.'));
	page();
	await screen.findByRole('heading', { name: '@scout' });
	await press('Stop all access');
	const dialog = within(await screen.findByRole('dialog'));
	await press('Stop all access', dialog);
	expect((await dialog.findByRole('alert')).textContent).toContain('It wasn’t stopped.');
});

it('lets its person look and stop, and not undo what the owner stopped', async () => {
	const mine = { ...SCOUT, mine: true };
	cmd.accessAgents.mockResolvedValue({ available: true, agents: [mine] });
	cmd.services.mockResolvedValue({ ...SERVICES, can_manage: false, people: [], agents: [] });
	cmd.aiAccounts.mockResolvedValue({ ...ACCOUNTS, can_manage: false });
	cmd.spendingOverview.mockResolvedValue({ ...SPENDING, can_manage: false });
	const { unmount } = page();
	expect(await screen.findByText('Works for you')).toBeTruthy();
	expect(await screen.findByText(/The owner sets it/)).toBeTruthy();
	expect(screen.getByRole('button', { name: 'Stop all access' })).toBeTruthy();
	expect(screen.queryByRole('button', { name: /Change|Give access|End/ })).toBeNull();
	unmount();

	queryClient.clear();
	const by = { at: NOW, by: 'Ada', by_me: false, can_allow: false };
	cmd.accessAgents.mockResolvedValue({ available: true, agents: [{ ...mine, stopped: by }] });
	page();
	expect(await screen.findByText(/Only the owner can allow it/)).toBeTruthy();
	expect(screen.queryByRole('button', { name: 'Allow it again' })).toBeNull();
});

it('says on a computer of one’s own that it runs as its person', async () => {
	cmd.accessAgents.mockResolvedValue({ available: false, agents: [] });
	cmd.services.mockResolvedValue({ ...SERVICES, available: false });
	page();
	expect(await screen.findByText('It runs as you')).toBeTruthy();
	expect(await screen.findByText(/\$21\.30 of \$25/)).toBeTruthy();
	expect(screen.queryByRole('button', { name: 'Stop all access' })).toBeNull();
	expect(screen.queryByText('What it can use')).toBeNull();
});

it('says so when the agent isn’t there, or nothing could be read', async () => {
	const { unmount } = page('tobi/gone');
	expect(await screen.findByText('This agent isn’t here')).toBeTruthy();
	unmount();
	queryClient.clear();
	cmd.accessAgents.mockRejectedValue(new Error('no'));
	page();
	expect(await screen.findByText('Couldn’t read what this agent can use')).toBeTruthy();
});

it('lists the agents, stopped ones first, each with its page', async () => {
	const many = Array.from({ length: 12 }, (_, i) => agent(`tobi/a${i}`, `@a${i}`));
	cmd.accessAgents.mockResolvedValue({ available: true, agents: [...many, STOPPED] });
	list();
	const links = await screen.findAllByRole('link', { name: /^Open/ });
	expect(links).toHaveLength(8);
	expect(links[0]!.getAttribute('href')).toBe('/settings/access?agent=tobi%2Fscout');
	expect(links[0]!.getAttribute('aria-label')).toBe('Open @scout of Tobi');
	expect(screen.getByText('All access stopped')).toBeTruthy();
	await userEvent.click(screen.getByRole('button', { name: 'Show all 13' }));
	expect(screen.getAllByRole('link', { name: /^Open/ })).toHaveLength(13);
});

it('lists them on a computer from what they spent', async () => {
	cmd.accessAgents.mockResolvedValue({ available: false, agents: [] });
	list();
	expect(await screen.findByRole('link', { name: 'Open @scout' })).toBeTruthy();
	expect(screen.queryByText(/Works for/)).toBeNull();
});
