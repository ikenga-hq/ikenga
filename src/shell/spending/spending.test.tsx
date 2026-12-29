// Settings › Spending: who sees what, the words for each state, changing a
// limit, and answering a request.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SpendingOverview, SpendLine } from '@/lib/tauri-cmd';

const mocks = vi.hoisted(() => ({
	spendingOverview: vi.fn(),
	spendingSetLimit: vi.fn(),
	spendingAnswer: vi.fn(),
	listeners: new Map<string, () => void>(),
}));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	spendingOverview: mocks.spendingOverview,
	spendingSetLimit: mocks.spendingSetLimit,
	spendingAnswer: mocks.spendingAnswer,
	listen: async (event: string, handler: () => void) => {
		mocks.listeners.set(event, handler);
		return () => mocks.listeners.delete(event);
	},
}));
vi.mock('@tanstack/react-router', async () => (await import('../people/test-router')).linkOnly);

import { installPersonOnly } from '@/lib/person-only';
import { SpendingPage } from './spending';

const line = (id: string, name: string, over: Partial<SpendLine> = {}): SpendLine => ({
	id,
	name,
	spent_usd: 1,
	unpriced_runs: 0,
	limit_usd: null,
	limit_source: null,
	extra_usd: 0,
	state: 'ok',
	...over,
});
const agent = (person: string, id: string, over: Partial<SpendLine> = {}) => ({
	...line(id, `@${id}`, over),
	person_id: person,
});

const TEAM: SpendingOverview = {
	month: '2026-12',
	month_ends_at: new Date(2027, 0, 1).getTime(),
	now: new Date(2026, 11, 29).getTime(),
	can_manage: true,
	me: 'ada',
	defaults: { person_usd: 80, agent_usd: 25 },
	total_usd: 93.5,
	people: [
		line('ada', 'Ada', { spent_usd: 62.1, limit_usd: 80, limit_source: 'default' }),
		line('tobi', 'Tobi', { spent_usd: 31.4, limit_usd: 40, limit_source: 'own', state: 'ok' }),
	],
	agents: [
		agent('ada', 'lead', {
			spent_usd: 21.3,
			limit_usd: 25,
			limit_source: 'default',
			state: 'near',
		}),
		agent('ada', 'nightly', {
			spent_usd: 25.1,
			limit_usd: 25,
			limit_source: 'default',
			state: 'reached',
		}),
		agent('tobi', 'scout', { spent_usd: 0, unpriced_runs: 3 }),
	],
	providers: [
		{ provider: 'anthropic', spent_usd: 90, basis: 'reported' },
		{ provider: 'openai', spent_usd: 3.5, basis: 'worked_out' },
	],
	own_sign_in_usd: 12.3,
	requests: [
		{
			id: 'r1',
			scope: 'agent',
			subject_id: 'nightly',
			subject_name: '@nightly',
			person_id: 'ada',
			spent_usd: 25.1,
			limit_usd: 25,
			month: '2026-12',
			session_id: 's1',
			asked_at: 1,
		},
	],
};
const SOLO: SpendingOverview = {
	...TEAM,
	defaults: { person_usd: null, agent_usd: null },
	total_usd: 46.4,
	people: [line('ada', 'Ada', { spent_usd: 46.4 })],
	agents: TEAM.agents.slice(0, 2),
	requests: [],
};
const EMPTY: SpendingOverview = {
	...SOLO,
	total_usd: 0,
	people: [line('ada', 'Ada', { spent_usd: 0 })],
	agents: [],
	providers: [],
	own_sign_in_usd: 0,
};

let served: SpendingOverview;
function show() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<SpendingPage />
		</QueryClientProvider>
	);
}
const row = (id: string) =>
	within(document.querySelector<HTMLElement>(`[data-spend-line="${id}"]`) as HTMLElement);
const total = () =>
	within(document.querySelector<HTMLElement>('[data-setting="spending"]') as HTMLElement);
const changeButtons = () => screen.queryAllByRole('button', { name: /^Change the limit/ });

beforeEach(() => {
	served = TEAM;
	mocks.spendingOverview.mockReset().mockImplementation(async (month?: string) => ({
		...served,
		month: month ?? served.month,
	}));
	mocks.spendingSetLimit.mockReset().mockResolvedValue(undefined);
	mocks.spendingAnswer.mockReset().mockResolvedValue(undefined);
	mocks.listeners.clear();
});
afterEach(cleanup);

describe('what the page shows', () => {
	it('gives the owner everyone, each with their agents, and says how close each is', async () => {
		show();
		const list = await screen.findByRole('list', { name: 'By person and agent' });
		expect(
			[...list.querySelectorAll<HTMLElement>('[data-spend-line]')].map((e) => e.dataset.spendLine)
		).toEqual(['person:ada', 'agent:lead', 'agent:nightly', 'person:tobi', 'agent:scout']);
		expect(row('person:ada').getByText(/Ada, you/)).toBeTruthy();
		expect(row('person:ada').getByText('Fine')).toBeTruthy();
		expect(row('person:ada').getByRole('img', { name: '77% of the limit' })).toBeTruthy();
		expect(row('agent:lead').getByText('Near the limit')).toBeTruthy();
		expect(row('agent:nightly').getByText('Limit reached')).toBeTruthy();
		expect(row('agent:nightly').getByRole('img', { name: '100% of the limit' })).toBeTruthy();
	});

	it('never shows a run without a price as costing nothing', async () => {
		show();
		await screen.findByRole('list', { name: 'By person and agent' });
		expect(row('agent:scout').getByText('3 runs, cost not known')).toBeTruthy();
		expect(row('agent:scout').queryByText('$0.00')).toBeNull();
		expect(row('agent:scout').getByText('No limit')).toBeTruthy();
		expect(row('agent:scout').queryByRole('img')).toBeNull();
	});

	it('says where each provider’s figure is from, and keeps your own sign-in apart', async () => {
		show();
		expect(await screen.findByText('Claude (Anthropic)')).toBeTruthy();
		expect(screen.getByText('Reported by the tool that ran')).toBeTruthy();
		expect(screen.getByText('Worked out from list prices')).toBeTruthy();
		expect(screen.getByText('$12.30 at list price')).toBeTruthy();
		expect(screen.getByText(/isn’t counted above, or towards a limit/)).toBeTruthy();
		expect(screen.getByText(/bill is the final word/)).toBeTruthy();
	});

	it('shows anyone else their own part, and nothing to change or answer', async () => {
		served = {
			...TEAM,
			can_manage: false,
			total_usd: 62.1,
			people: TEAM.people.slice(0, 1),
			agents: TEAM.agents.slice(0, 2),
		};
		show();
		await screen.findByRole('list', { name: 'By agent' });
		expect(total().getByText(/\$62\.10 of \$80 in December/)).toBeTruthy();
		expect(screen.getByText(/The owner sets the limits/)).toBeTruthy();
		expect(changeButtons()).toEqual([]);
		expect(screen.queryByText('Default limits')).toBeNull();
		expect(screen.getByText('@nightly reached its $25 limit')).toBeTruthy();
		expect(screen.getByText(/Until the owner answers/)).toBeTruthy();
		expect(screen.queryByRole('button', { name: /Allow|Keep it stopped/ })).toBeNull();
	});

	it('shows someone alone no list of people: their line is the total', async () => {
		served = SOLO;
		show();
		await screen.findByRole('list', { name: 'By agent' });
		expect(document.querySelector('[data-spend-line^="person:"]')).toBeNull();
		expect(screen.queryByText('Each person')).toBeNull();
		expect(total().getByText('$46.40 in December')).toBeTruthy();
		await userEvent.click(
			screen.getByRole('button', { name: 'Change the limit for everything together' })
		);
		expect(screen.queryByRole('radio', { name: /Default/ })).toBeNull();
		await userEvent.click(screen.getByRole('radio', { name: 'An amount' }));
		await userEvent.type(screen.getByLabelText('Dollars a month'), '200{Enter}');
		expect(mocks.spendingSetLimit).toHaveBeenCalledWith('person', 'ada', {
			kind: 'amount',
			usd: 200,
		});
	});

	it('says when nothing was spent, and limits can be set all the same', async () => {
		served = EMPTY;
		show();
		expect(await screen.findByText('Nothing spent yet in December')).toBeTruthy();
		expect(screen.queryByRole('list', { name: 'By agent' })).toBeNull();
		expect(screen.getByText('Each agent')).toBeTruthy();
		expect(changeButtons()).toHaveLength(2);
	});

	it('says that it couldn’t be read, and reads again', async () => {
		mocks.spendingOverview.mockRejectedValueOnce(new Error('store_unavailable: no store'));
		show();
		expect((await screen.findByRole('alert')).textContent).toContain(
			'Couldn’t read what was spent'
		);
		await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
		expect(await screen.findByText('$93.50 in December')).toBeTruthy();
	});

	it('says when somebody’s access has ended, and offers no limit to change', async () => {
		served = {
			...TEAM,
			people: [
				TEAM.people[0],
				line('tobi', 'Tobi', {
					spent_usd: 31.4,
					limit_usd: 0,
					limit_source: 'ended',
					state: 'reached',
				}),
			],
		};
		show();
		expect(await screen.findByText('Access ended')).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'Change the limit for Tobi' })).toBeNull();
	});

	it('says that it is reading', () => {
		mocks.spendingOverview.mockReturnValue(new Promise(() => {}));
		show();
		expect(screen.getByRole('status').textContent).toBe('Reading what was spent…');
	});

	it('shows a past month as figures only', async () => {
		show();
		await userEvent.selectOptions(await screen.findByLabelText('Month'), '2026-10');
		expect(await screen.findByText('$93.50 in October')).toBeTruthy();
		expect(mocks.spendingOverview).toHaveBeenLastCalledWith('2026-10');
		expect(changeButtons()).toEqual([]);
		expect(screen.queryByText('@nightly reached its $25 limit')).toBeNull();
	});

	it('reads again when something changed', async () => {
		show();
		await screen.findByText('$93.50 in December');
		served = { ...TEAM, total_usd: 95 };
		act(() => mocks.listeners.get('spending://changed')?.());
		expect(await screen.findByText('$95.00 in December')).toBeTruthy();
	});
});

describe('changing a limit', () => {
	const open = async (name: string) =>
		userEvent.click(await screen.findByRole('button', { name: `Change the limit for ${name}` }));

	it('starts from what there is, and gives one agent its own', async () => {
		show();
		await open('@lead');
		const form = within(screen.getByRole('form', { name: 'Limit for @lead' }));
		expect(form.getByRole<HTMLInputElement>('radio', { name: 'Default ($25)' }).checked).toBe(true);
		await userEvent.click(form.getByRole('radio', { name: 'Own amount' }));
		const box = form.getByLabelText('Dollars a month');
		await userEvent.clear(box);
		await userEvent.type(box, '20');
		expect(form.getByText(/\$21\.30 is spent already/)).toBeTruthy();
		await userEvent.clear(box);
		await userEvent.type(box, '40');
		await userEvent.click(form.getByRole('button', { name: 'Save' }));
		expect(mocks.spendingSetLimit).toHaveBeenCalledWith('agent', 'lead', {
			kind: 'amount',
			usd: 40,
		});
		await waitFor(() => expect(screen.queryByRole('form', { name: 'Limit for @lead' })).toBeNull());
		await waitFor(() =>
			expect(document.activeElement?.getAttribute('aria-label')).toBe('Change the limit for @lead')
		);
	});

	it('goes back to the default, or to no limit', async () => {
		show();
		await open('Tobi');
		expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Own amount' }).checked).toBe(true);
		await userEvent.click(screen.getByRole('radio', { name: 'Default ($80)' }));
		await userEvent.click(screen.getByRole('button', { name: 'Save' }));
		expect(mocks.spendingSetLimit).toHaveBeenLastCalledWith('person', 'tobi', { kind: 'default' });
		await waitFor(() => expect(screen.queryByRole('radio')).toBeNull());
		await open('Tobi');
		await userEvent.click(screen.getByRole('radio', { name: 'No limit' }));
		await userEvent.click(screen.getByRole('button', { name: 'Save' }));
		expect(mocks.spendingSetLimit).toHaveBeenLastCalledWith('person', 'tobi', { kind: 'none' });
	});

	it('clears a default, which has no default of its own', async () => {
		show();
		await open('each agent');
		expect(screen.queryByRole('radio', { name: /Default/ })).toBeNull();
		await userEvent.click(screen.getByRole('radio', { name: 'No limit' }));
		await userEvent.click(screen.getByRole('button', { name: 'Save' }));
		expect(mocks.spendingSetLimit).toHaveBeenCalledWith('agent', null, { kind: 'none' });
	});

	it('refuses what isn’t an amount, keeps a refusal in view, and Escape leaves', async () => {
		mocks.spendingSetLimit.mockRejectedValue(new Error('forbidden: Only the owner can do this.'));
		show();
		await open('each person');
		const box = screen.getByLabelText('Dollars a month');
		await userEvent.clear(box);
		await userEvent.type(box, 'lots{Enter}');
		expect(screen.getByRole('alert').textContent).toContain('Write an amount in dollars');
		expect(mocks.spendingSetLimit).not.toHaveBeenCalled();
		await userEvent.clear(box);
		await userEvent.type(box, '90{Enter}');
		expect((await screen.findByText(/The limit wasn’t changed/)).textContent).toContain(
			'Only the owner can do this.'
		);
		await userEvent.keyboard('{Escape}');
		expect(screen.queryByLabelText('Dollars a month')).toBeNull();
	});
});

describe('a request to go past a limit', () => {
	it('offers an amount that can be changed', async () => {
		show();
		const box = await screen.findByLabelText('More this month, in dollars');
		expect(screen.getByRole('button', { name: 'Allow $5 more this month' })).toBeTruthy();
		await userEvent.clear(box);
		expect(
			screen.getByRole('button', { name: 'Allow more this month' }).getAttribute('aria-disabled')
		).toBe('true');
		await userEvent.type(box, '12.50{Enter}');
		expect(mocks.spendingAnswer).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole('button', { name: 'Allow $12.50 more this month' }));
		expect(mocks.spendingAnswer).toHaveBeenCalledWith('r1', { kind: 'allow', extra_usd: 12.5 });
		expect(await screen.findByText('Allowed $12.50 more this month')).toBeTruthy();
	});

	it('names the limit with what was allowed on top already', async () => {
		const agents = TEAM.agents.map((a) => (a.id === 'nightly' ? { ...a, extra_usd: 5 } : a));
		served = { ...TEAM, agents };
		show();
		expect(await screen.findByText('@nightly reached its $30 limit')).toBeTruthy();
	});

	it('about last month doesn’t borrow what was allowed this month', async () => {
		const agents = TEAM.agents.map((a) => (a.id === 'nightly' ? { ...a, extra_usd: 5 } : a));
		served = { ...TEAM, agents, requests: [{ ...TEAM.requests[0]!, month: '2026-11' }] };
		show();
		expect(await screen.findByText('@nightly reached its $25 limit')).toBeTruthy();
	});

	it('can stay stopped, and a refused answer can be given again', async () => {
		mocks.spendingAnswer.mockRejectedValueOnce(new Error('conflict: It was answered already.'));
		show();
		await userEvent.click(await screen.findByRole('button', { name: 'Keep it stopped' }));
		expect((await screen.findByRole('alert')).textContent).toBe(
			'Not done: It was answered already.'
		);
		await userEvent.click(screen.getByRole('button', { name: 'Keep it stopped' }));
		expect(mocks.spendingAnswer).toHaveBeenLastCalledWith('r1', { kind: 'stay' });
		expect(await screen.findByText('It stays stopped')).toBeTruthy();
	});

	it('takes a person’s press only, for an answer and for a limit', async () => {
		const stop = installPersonOnly();
		try {
			show();
			const allow = await screen.findByRole('button', { name: 'Allow $5 more this month' });
			act(() => allow.click());
			act(() => screen.getByRole('button', { name: 'Keep it stopped' }).click());
			expect(mocks.spendingAnswer).not.toHaveBeenCalled();
			act(() => screen.getByRole('button', { name: 'Change the limit for each agent' }).click());
			act(() => screen.getByRole('button', { name: 'Save' }).click());
			expect(mocks.spendingSetLimit).not.toHaveBeenCalled();
		} finally {
			stop();
		}
	});
});
