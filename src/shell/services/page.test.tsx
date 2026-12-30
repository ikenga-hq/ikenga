// Settings › Access › GitHub: connecting it, giving and ending access, asking
// for it, and answering what waits.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ServiceAsk, ServiceGranted, ServiceRequest, Services } from '@/lib/tauri-cmd';

const cmd = vi.hoisted(() => ({
	services: vi.fn(),
	serviceKeyTest: vi.fn(),
	serviceConnect: vi.fn(),
	serviceDisconnect: vi.fn(),
	serviceRepos: vi.fn(),
	serviceGive: vi.fn(),
	serviceEnd: vi.fn(),
	serviceAsk: vi.fn(),
	serviceRequest: vi.fn(),
	serviceAnswer: vi.fn(),
}));
const listeners = vi.hoisted(() => new Map<string, () => void>());
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	...cmd,
	listen: async (event: string, handler: () => void) => {
		listeners.set(event, handler);
		return () => listeners.delete(event);
	},
}));
vi.mock('@tanstack/react-router', async () => (await import('../people/test-router')).linkOnly);

import { installPersonOnly } from '@/lib/person-only';
import { queryClient } from '@/lib/query-client';
import { endOf } from '@/lib/services';

import { GithubPage } from './page';

// Made up.
const KEY = 'github_pat_made_up_for_a_test_0000Qx7A';
const WEB = 'kola-studio/kola-web';
const NOW = Date.now();
const DAY = 86_400_000;

const EMPTY: Services = {
	available: true,
	can_manage: true,
	key: null,
	me: { level: 'use', repos: null, ends_at: null, ask_before_deleting: false },
	grants: [],
	always: [],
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
const CONNECTED: Services = {
	...EMPTY,
	key: {
		state: 'working',
		state_at: NOW,
		account: 'kola-bot',
		last4: 'Qx7A',
		added_at: NOW - 3 * DAY,
		added_by: 'Ada',
		tested_at: NOW,
	},
};
const grant = (over: Partial<ServiceGranted> = {}): ServiceGranted =>
	({
		scope: 'person',
		subject_id: 'tobi',
		person_id: 'tobi',
		name: 'Tobi',
		given_at: NOW - DAY,
		person_level: null,
		week: { used: 12, asked: 0, refused: 1 },
		last_used_at: NOW - 60_000,
		ended: false,
		level: 'ask',
		repos: [WEB],
		ends_at: null,
		ask_before_deleting: false,
		...over,
	}) as ServiceGranted;
const SCOUT = grant({
	scope: 'agent',
	subject_id: 'tobi/scout',
	name: '@scout',
	level: 'use',
	person_level: 'ask',
});
const ASK: ServiceAsk = {
	id: 'a1',
	kind: 'use',
	person_id: 'tobi',
	person_name: 'Tobi',
	agent_id: 'tobi/scout',
	agent_name: '@scout',
	repo: WEB,
	level: null,
	reason: '',
	words: 'merge pull request #212',
	deletes: false,
	asked_at: NOW - 60_000,
	ends_at: NOW + DAY - 60_000,
	state: 'waiting',
	answered_by: null,
	answered_at: null,
	status: null,
	person_level: 'use',
	can_answer: true,
	can_always: true,
	always_words: 'merge pull requests',
};
const WHOLE: ServiceRequest = {
	...ASK,
	method: 'PUT',
	path: `/repos/${WEB}/pulls/212/merge`,
	body: '{ "merge_method": "squash" }',
	answer_text: null,
};
const WANTS: ServiceRequest = {
	...WHOLE,
	id: 'a2',
	kind: 'access',
	agent_id: null,
	agent_name: null,
	level: 'ask',
	reason: 'To open pull requests for the new page',
	words: '',
	method: null,
	path: null,
	body: null,
	can_always: false,
	always_words: null,
	person_level: null,
	would: { level: 'ask', repos: [WEB], ends_at: null, ask_before_deleting: false },
};

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const none = (name: string | RegExp) => expect(screen.queryByRole('button', { name })).toBeNull();
const show = async (data: Services = CONNECTED) => {
	cmd.services.mockResolvedValue(data);
	const view = render(<GithubPage />);
	await waitFor(() => expect(document.querySelector('[data-github="ready"]')).toBeTruthy());
	return view;
};
const paste = (text: string) =>
	act(async () => {
		fireEvent.paste(screen.getByLabelText('Access token from GitHub'), {
			clipboardData: { getData: () => text },
		});
	});
const leftBehind = () =>
	[
		document.documentElement.outerHTML,
		...[...document.querySelectorAll('input')].map((i) => i.value),
		JSON.stringify({ ...localStorage }),
		JSON.stringify({ ...sessionStorage }),
		window.location.href,
		...[queryClient.getQueryCache(), queryClient.getMutationCache()].map((c) =>
			JSON.stringify(c.getAll().map((q) => q.state))
		),
	].join('\n');

let logged: string[];
beforeEach(() => {
	queryClient.clear();
	listeners.clear();
	for (const f of Object.values(cmd)) f.mockReset();
	cmd.serviceKeyTest.mockResolvedValue({ ok: true, account: 'kola-bot', last4: 'Qx7A' });
	cmd.serviceConnect.mockResolvedValue(CONNECTED);
	cmd.serviceRepos.mockResolvedValue({ repos: [WEB, 'kola-studio/docs'], more: false });
	cmd.serviceRequest.mockImplementation(async (id: string) => (id === 'a2' ? WANTS : WHOLE));
	logged = [];
	for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
		vi.spyOn(console, level).mockImplementation(
			(...a) => void logged.push(a.map(String).join(' '))
		);
	}
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe('the key', () => {
	it('is tested on paste, connected, and nowhere afterwards', async () => {
		await show(EMPTY);
		expect(screen.queryByText('Who can use it')).toBeNull();
		await userEvent.click(button('Connect GitHub'));
		const dialog = within(screen.getByRole('dialog', { name: 'Connect GitHub' }));
		const connect = dialog.getByRole('button', { name: 'Connect GitHub' }) as HTMLButtonElement;
		expect(connect.disabled).toBe(true);
		await paste(`${KEY}\n`);
		expect(cmd.serviceKeyTest).toHaveBeenCalledWith(KEY);
		expect(dialog.getByText('It belongs to kola-bot.')).toBeTruthy();
		expect(leftBehind()).not.toContain(KEY);
		cmd.services.mockResolvedValue(CONNECTED);
		await userEvent.click(connect);
		expect(cmd.serviceConnect).toHaveBeenCalledWith(KEY);
		expect(await screen.findByText('Belongs to kola-bot on GitHub')).toBeTruthy();
		expect(screen.getByRole('status').textContent).toBe('GitHub is connected.');
		expect(leftBehind()).not.toContain('github_pat_');
		expect(logged.join('\n')).not.toContain('github_pat_');
	});

	it('of another kind isn’t sent anywhere, and one GitHub refuses isn’t kept', async () => {
		await show(EMPTY);
		await userEvent.click(button('Connect GitHub'));
		await paste('gho_madeupforatest000000000000');
		expect(cmd.serviceKeyTest).not.toHaveBeenCalled();
		expect(screen.getByRole('alert').textContent).toMatch(/github_pat_ or ghp_/);
		cmd.serviceKeyTest.mockResolvedValue({ ok: false, reason: 'refused', message: 'no' });
		await paste(KEY);
		expect(screen.getByRole('alert').textContent).toMatch(/GitHub turned this token down/);
		expect(leftBehind()).not.toContain(KEY);
		expect(cmd.serviceConnect).not.toHaveBeenCalled();
	});

	it('can be tested again when GitHub couldn’t be reached', async () => {
		cmd.serviceKeyTest.mockResolvedValueOnce({ ok: false, reason: 'unreachable', message: '' });
		await show(EMPTY);
		await userEvent.click(button('Connect GitHub'));
		await paste(KEY);
		expect(screen.getByText(/nothing was saved/)).toBeTruthy();
		await userEvent.click(button('Try again'));
		expect(cmd.serviceKeyTest).toHaveBeenCalledTimes(2);
		expect(screen.getByText('Tested just now, and it works')).toBeTruthy();
	});

	it('that stopped working says so, and is replaced or taken away', async () => {
		await show({ ...CONNECTED, key: { ...CONNECTED.key!, state: 'refused' } });
		expect(screen.getByText('Turned down')).toBeTruthy();
		expect(screen.getByText(/nobody can use it through Ikenga/)).toBeTruthy();
		await userEvent.click(button('Replace the key'));
		expect(screen.getByRole('dialog').textContent).toContain('the one that ends in Qx7A');
		await userEvent.click(button('Cancel'));
		await userEvent.click(button('Disconnect'));
		cmd.serviceDisconnect.mockResolvedValue(EMPTY);
		cmd.services.mockResolvedValue(EMPTY);
		await userEvent.click(
			within(screen.getByRole('dialog')).getByRole('button', { name: 'Disconnect' })
		);
		expect(await screen.findByText('GitHub isn’t connected yet')).toBeTruthy();
	});
});

describe('giving access', () => {
	const open = async (data?: Services) => {
		await show(data);
		await userEvent.click(button('Give access'));
		return within(screen.getByRole('dialog', { name: 'Give access to GitHub' }));
	};

	it('needs a person or an agent and a project, and gives just those', async () => {
		const d = await open();
		await userEvent.click(d.getByRole('button', { name: 'Give access' }));
		expect(d.getByText('Choose who gets access.')).toBeTruthy();
		expect(d.getByText('Choose at least one project.')).toBeTruthy();
		expect(cmd.serviceGive).not.toHaveBeenCalled();
		// The owner has it all, so isn't listed. Their agents are.
		const who = d.getByLabelText('Who') as HTMLSelectElement;
		expect([...who.options].map((o) => o.text)).toEqual([
			'Choose a person or an agent',
			'Tobi',
			'@lead, works for Ada',
			'@scout, works for Tobi',
		]);
		await userEvent.selectOptions(who, 'Tobi');
		await userEvent.click(await d.findByLabelText(WEB));
		await userEvent.click(d.getByLabelText(/^End of this week/));
		const given = { ...CONNECTED, grants: [grant()] };
		cmd.serviceGive.mockResolvedValue(given);
		cmd.services.mockResolvedValue(given);
		await userEvent.click(d.getByRole('button', { name: 'Give access' }));
		expect(cmd.serviceGive).toHaveBeenCalledWith(
			{ scope: 'person', subject_id: 'tobi' },
			{
				level: 'ask',
				repos: [WEB],
				ends_at: endOf('week', new Date()),
				ask_before_deleting: false,
			},
			undefined
		);
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(document.querySelector('[data-grant="tobi"]')?.textContent).toContain('Use, ask first');
	});

	it('to an agent says that it never gets more than its person', async () => {
		const d = await open({ ...CONNECTED, grants: [grant()] });
		await userEvent.selectOptions(d.getByLabelText('Who'), '@scout, works for Tobi');
		await userEvent.click(d.getByLabelText(/^Use No questions|^Use$/));
		expect(d.getByText(/Tobi has “Use, ask first”\. An agent never has more/)).toBeTruthy();
		await userEvent.selectOptions(d.getByLabelText('Who'), '@lead, works for Ada');
		expect(d.queryByText(/An agent never has more/)).toBeNull();
		cleanup();
		queryClient.clear();
		const without = await open();
		await userEvent.selectOptions(without.getByLabelText('Who'), '@scout, works for Tobi');
		expect(without.getByText(/Tobi has no access to GitHub here, so @scout can’t/)).toBeTruthy();
	});

	it('takes a typed project with Enter, without giving access yet', async () => {
		cmd.serviceRepos.mockRejectedValue(new Error('unreachable: no answer from GitHub'));
		const d = await open();
		const box = d.getByLabelText('Find or add a project');
		await userEvent.type(box, 'kola{Enter}');
		expect(d.getByText(/Write it as owner\/name/)).toBeTruthy();
		await userEvent.clear(box);
		await userEvent.type(box, 'https://github.com/Kola-Studio/Api{Enter}');
		expect(d.getByRole('button', { name: 'Take out kola-studio/api' })).toBeTruthy();
		expect(cmd.serviceGive).not.toHaveBeenCalled();
		await userEvent.click(d.getByRole('button', { name: 'Take out kola-studio/api' }));
		expect(d.queryByRole('list', { name: 'Chosen projects' })).toBeNull();
	});

	it('doesn’t take a day that has passed, and says when nothing was given', async () => {
		const d = await open();
		await userEvent.selectOptions(d.getByLabelText('Who'), 'Tobi');
		await userEvent.click(d.getByLabelText(/^Every project/));
		await userEvent.click(d.getByLabelText(/^A date/));
		fireEvent.change(d.getByLabelText('Last day'), { target: { value: '2020-01-31' } });
		await userEvent.click(d.getByRole('button', { name: 'Give access' }));
		expect(d.getByRole('alert').textContent).toBe('Choose today or a later day.');
		expect(cmd.serviceGive).not.toHaveBeenCalled();
		await userEvent.click(d.getByLabelText(/^No end date/));
		cmd.serviceGive.mockRejectedValue(new Error('forbidden: only the owner can do this'));
		await userEvent.click(d.getByRole('button', { name: 'Give access' }));
		expect((await d.findByRole('alert')).textContent).toMatch(/^No access was given\./);
		expect(cmd.serviceGive.mock.lastCall?.[1]).toMatchObject({ repos: null, ends_at: null });
	});

	it('can be changed and ended, one by one', async () => {
		const over = grant({
			subject_id: 'uche',
			name: 'Uche',
			ended: true,
			level: null,
			ends_at: NOW - DAY,
		} as never);
		await show({ ...CONNECTED, grants: [grant(), SCOUT, over] });
		const row = document.querySelector<HTMLElement>('[data-grant="tobi/scout"]')!;
		expect(row.textContent).toContain('Agent of Tobi');
		expect(row.textContent).toContain('“Use, ask first” now: Tobi has no more');
		expect(row.textContent).toContain('12 used, 1 refused');
		none('End Uche’s access');
		expect(button('Give Uche access again')).toBeTruthy();

		await userEvent.click(button('Change what @scout can do'));
		const d = within(screen.getByRole('dialog', { name: 'Change what @scout can do' }));
		await userEvent.click(d.getByLabelText('Always ask before deleting for good'));
		cmd.serviceGive.mockResolvedValue(CONNECTED);
		await userEvent.click(d.getByRole('button', { name: 'Save' }));
		expect(cmd.serviceGive).toHaveBeenCalledWith(
			{ scope: 'agent', subject_id: 'tobi/scout' },
			{ level: 'use', repos: [WEB], ends_at: null, ask_before_deleting: true },
			undefined
		);

		cmd.serviceEnd.mockResolvedValue(CONNECTED);
		await waitFor(() => expect(button('End Tobi’s access')).toBeTruthy());
		await userEvent.click(button('End Tobi’s access'));
		const end = within(screen.getByRole('dialog', { name: 'End Tobi’s access to GitHub?' }));
		expect(end.getByText(/Their agents can’t use GitHub either/)).toBeTruthy();
		await userEvent.click(end.getByRole('button', { name: 'End access' }));
		expect(cmd.serviceEnd.mock.calls[0][0]).toMatchObject({ scope: 'person', subject_id: 'tobi' });
	});
});

describe('what waits', () => {
	const waiting: Services = { ...CONNECTED, asks: [ASK] };

	it('shows all of what would be sent, and is allowed once', async () => {
		await show(waiting);
		const group = within(
			await screen.findByRole('group', {
				name: 'Answer for @scout wants to merge pull request #212',
			})
		);
		expect(
			group.getByText(/PUT \/repos\/kola-studio\/kola-web\/pulls\/212\/merge/).textContent
		).toBe(`PUT /repos/${WEB}/pulls/212/merge\n\n{ "merge_method": "squash" }`);
		cmd.serviceAnswer.mockResolvedValue(CONNECTED);
		await userEvent.click(group.getByRole('button', { name: 'Allow once' }));
		expect(cmd.serviceAnswer).toHaveBeenCalledWith('a1', 'once');
	});

	it('asks once more before “always”, which starts on the safe side', async () => {
		await show(waiting);
		await userEvent.click(await screen.findByRole('button', { name: 'Always for this project' }));
		expect(
			screen.getByText(
				/From now on, @scout can merge pull requests in kola-studio\/kola-web without asking/
			)
		).toBeTruthy();
		expect(document.activeElement?.textContent).toBe('Back');
		expect(cmd.serviceAnswer).not.toHaveBeenCalled();
		cmd.serviceAnswer.mockResolvedValue(CONNECTED);
		await userEvent.click(button('Allow from now on'));
		expect(cmd.serviceAnswer).toHaveBeenCalledWith('a1', 'always');
	});

	it('can’t be allowed before all of it was read', async () => {
		cmd.serviceRequest.mockRejectedValue(new Error('not_found: it is gone'));
		await show(waiting);
		await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy(), { timeout: 4000 });
		expect(screen.getByRole('alert').textContent).toContain('can’t be answered here yet');
		none(/Allow/);
	});

	it('stays with the reason when an answer was refused', async () => {
		await show(waiting);
		cmd.serviceAnswer.mockRejectedValue(new Error('conflict: it was already answered'));
		await userEvent.click(await screen.findByRole('button', { name: 'Deny' }));
		expect((await screen.findByRole('alert')).textContent).toMatch(
			/^Not done: .*already answered/i
		);
	});

	it('for access is given as asked, or changed first', async () => {
		await show({ ...CONNECTED, asks: [WANTS] });
		expect(await screen.findByText('To open pull requests for the new page')).toBeTruthy();
		expect(screen.getByText(`Use, ask first, in ${WEB}`)).toBeTruthy();
		await userEvent.click(button('Change it first'));
		const d = within(screen.getByRole('dialog', { name: 'Give access to GitHub' }));
		await userEvent.click(d.getByLabelText(/^Look/));
		cmd.serviceGive.mockResolvedValue(CONNECTED);
		await userEvent.click(d.getByRole('button', { name: 'Give access' }));
		expect(cmd.serviceGive).toHaveBeenCalledWith(
			{ scope: 'person', subject_id: 'tobi' },
			{ level: 'look', repos: [WEB], ends_at: null, ask_before_deleting: false },
			'a2'
		);
	});

	it('lists what came of the others, and what needs no more asking', async () => {
		await show({
			...CONNECTED,
			asks: [{ ...ASK, state: 'denied', answered_by: 'Ada', answered_at: NOW }],
			always: [
				{
					scope: 'agent',
					subject_id: 'tobi/scout',
					name: '@scout',
					words: 'merge pull requests',
					repo: WEB,
					action: 'merge',
				},
			],
		});
		expect(screen.getByText(/Denied\. Nothing was sent\. Ada answered just now\./)).toBeTruthy();
		cmd.serviceEnd.mockResolvedValue(CONNECTED);
		await userEvent.click(button(`Ask again before @scout can merge pull requests in ${WEB}`));
		expect(cmd.serviceEnd.mock.calls[0]).toMatchObject([
			{ scope: 'agent', subject_id: 'tobi/scout' },
			{ repo: WEB, action: 'merge' },
		]);
	});

	it('is read again when the server says that something changed', async () => {
		await show();
		expect(screen.queryByText('Waiting for an answer')).toBeNull();
		cmd.services.mockResolvedValue(waiting);
		await act(async () => {
			for (const tell of listeners.values()) tell();
		});
		expect(await screen.findByText('Waiting for an answer')).toBeTruthy();
	});

	it('takes answers and changes from a person’s own press only', async () => {
		const off = installPersonOnly();
		await show({ ...waiting, grants: [grant()] });
		const press = (b: HTMLElement) => act(async () => b.click());
		await press(await screen.findByRole('button', { name: 'Allow once' }));
		await press(button('Deny'));
		await press(button('Always for this project'));
		await press(button('Allow from now on'));
		expect(cmd.serviceAnswer).not.toHaveBeenCalled();
		await press(button('End Tobi’s access'));
		await press(button('End access'));
		expect(cmd.serviceEnd).not.toHaveBeenCalled();
		off();
	});
});

describe('somebody who isn’t the owner', () => {
	const MINE: Services = {
		...EMPTY,
		can_manage: false,
		key: { state: 'working', state_at: NOW },
		me: null,
		people: [],
		agents: [],
	};

	it('asks for one project, with a reason', async () => {
		await show(MINE);
		none(/Give access|Connect|Replace/);
		await userEvent.click(button('Ask for access'));
		const d = within(screen.getByRole('dialog', { name: 'Ask for access to GitHub' }));
		await userEvent.click(d.getByRole('button', { name: 'Ask' }));
		expect(d.getByRole('alert').textContent).toMatch(/Say what it’s for/);
		await userEvent.type(d.getByLabelText('Project on GitHub'), WEB);
		await userEvent.type(d.getByLabelText('What it’s for'), 'The new page');
		cmd.serviceAsk.mockResolvedValue(MINE);
		await userEvent.click(d.getByRole('button', { name: 'Ask' }));
		expect(cmd.serviceAsk).toHaveBeenCalledWith(WEB, 'ask', 'The new page');
	});

	it('sees their own access and requests, and answers none that aren’t theirs', async () => {
		cmd.serviceRequest.mockResolvedValue({ ...WANTS, can_answer: false });
		await show({
			...MINE,
			me: grant() as never,
			grants: [grant()],
			asks: [{ ...WANTS, can_answer: false }],
		});
		expect(screen.getByText('You and your agents')).toBeTruthy();
		expect(await screen.findByText('Waiting for the owner to answer.')).toBeTruthy();
		none(/Give|Change|End|Ask for more/);
	});
});

it('says that this computer doesn’t need it', async () => {
	await show({ ...EMPTY, available: false, can_manage: false, me: null });
	expect(screen.getByText('This needs a server people sign in to')).toBeTruthy();
	none(/Connect/);
});

it('says so when it can’t be read, and tries again', async () => {
	cmd.services.mockRejectedValueOnce(new Error('unavailable: no store'));
	render(<GithubPage />);
	expect(await screen.findByText('Couldn’t read who can use GitHub')).toBeTruthy();
	cmd.services.mockResolvedValue(CONNECTED);
	await userEvent.click(button('Try again'));
	expect(await screen.findByText('Belongs to kola-bot on GitHub')).toBeTruthy();
});
