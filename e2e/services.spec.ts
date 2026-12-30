// GitHub for a team, in a browser on a server with accounts: connecting it with
// one key, giving access, and answering a change that waits.
//
// Screenshots go to `$SERVICES_SCREENSHOT_DIR` when set, else to the test
// output dir.

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';

import { installRemoteMock } from './fixtures/remote-mock';
import { type MockResponses, seatResponses } from './fixtures/tauri-mock';

const NOW = Date.now();
const MIN = 60_000;
const DAY = 86_400_000;
const WEB = 'kola-studio/kola-web';
// Made up.
const KEY = 'github_pat_made_up_for_a_test_0000Qx7A';

const EMPTY = {
	available: true,
	can_manage: true,
	key: null,
	me: { level: 'use', repos: null, ends_at: null, ask_before_deleting: false },
	grants: [],
	always: [],
	people: [
		{ id: 'p-1', name: 'Ada', owner: true },
		{ id: 'p-2', name: 'Tobi', owner: false },
		{ id: 'p-3', name: 'Ngozi', owner: false },
	],
	agents: [
		{ id: 'p-1/nightly', name: '@nightly', person_id: 'p-1' },
		{ id: 'p-2/scout', name: '@scout', person_id: 'p-2' },
	],
	asks: [],
};
const CONNECTED = {
	...EMPTY,
	key: {
		state: 'working',
		state_at: NOW - 5 * MIN,
		account: 'kola-studio-bot',
		last4: 'Qx7A',
		added_at: NOW - 3 * DAY,
		added_by: 'Ada',
		tested_at: NOW - 5 * MIN,
	},
};
const grant = (subject_id: string, name: string, over: object = {}) => ({
	scope: subject_id.includes('/') ? 'agent' : 'person',
	subject_id,
	person_id: subject_id.split('/')[0],
	name,
	given_at: NOW - 3 * DAY,
	person_level: null,
	week: { used: 0, asked: 0, refused: 0 },
	last_used_at: null,
	ended: false,
	level: 'ask',
	repos: [WEB],
	ends_at: null,
	ask_before_deleting: false,
	...over,
});
const ASK = {
	id: 'a1',
	kind: 'use',
	person_id: 'p-2',
	person_name: 'Tobi',
	agent_id: 'p-2/scout',
	agent_name: '@scout',
	repo: WEB,
	level: null,
	reason: '',
	words: 'merge pull request #212',
	deletes: false,
	asked_at: NOW - 4 * MIN,
	ends_at: NOW + DAY - 4 * MIN,
	state: 'waiting',
	answered_by: null,
	answered_at: null,
	status: null,
	person_level: 'use',
	can_answer: true,
	can_always: true,
	always_words: 'merge pull requests',
};
const WHOLE = {
	...ASK,
	method: 'PUT',
	path: `/repos/${WEB}/pulls/212/merge`,
	body: '{\n  "merge_method": "squash",\n  "commit_title": "Fix the login redirect"\n}',
	answer_text: null,
};
const BUSY = {
	...CONNECTED,
	grants: [
		grant('p-2', 'Tobi', {
			level: 'use',
			week: { used: 48, asked: 0, refused: 0 },
			last_used_at: NOW - 40 * MIN,
		}),
		grant('p-3', 'Ngozi', { repos: null, level: 'look', ends_at: NOW + 9 * DAY }),
		grant('p-2/scout', '@scout', {
			person_level: 'use',
			week: { used: 212, asked: 6, refused: 1 },
			last_used_at: NOW - 4 * MIN,
		}),
	],
	always: [
		{
			scope: 'agent',
			subject_id: 'p-2/scout',
			name: '@scout',
			words: 'close issues',
			repo: WEB,
			action: 'issue.close',
		},
	],
	asks: [
		ASK,
		{
			...ASK,
			id: 'a0',
			words: 'publish the release v1.4',
			asked_at: NOW - 70 * MIN,
			state: 'denied',
			answered_by: 'Ada',
			answered_at: NOW - 60 * MIN,
		},
	],
};
const ACCESS = {
	server: true,
	view: 'all',
	keys: [{ name: 'OPENAI_API_KEY', reach: 'everyone', personId: null }],
	ownKeys: [],
	unreadable: [],
	people: [
		{
			id: 'p-1',
			name: 'ada',
			me: true,
			disabled: false,
			agents: [{ name: 'nightly', projects: 1 }],
			agentsSeenAt: NOW,
			restartNeeded: false,
			packages: [],
		},
	],
};
const NOTICE = {
	id: 7,
	kind: 'system',
	title: '@scout wants to merge pull request #212',
	body: `In ${WEB}, for Tobi`,
	action: { kind: 'service.decide', requestId: 'a1', requestKind: 'use' },
	source: 'services',
	dedupeKey: 'service:a1',
	count: 1,
	createdAt: NOW - 4 * MIN,
	updatedAt: NOW - 4 * MIN,
	readAt: null,
	resolvedAt: null,
	projectId: null,
	can_decide: true,
	waiting_on: null,
};

function shotPath(testInfo: TestInfo, name: string): string {
	const dir = process.env.SERVICES_SCREENSHOT_DIR;
	return dir ? path.join(dir, name) : testInfo.outputPath(name);
}

async function boot(
	page: Page,
	responses: MockResponses = {},
	mode: 'dark' | 'light' = 'dark',
	at = '/'
) {
	const errors: string[] = [];
	const heard: string[] = [];
	page.on('pageerror', (e) => errors.push(e.message));
	page.on('console', (m) => heard.push(m.text()));
	await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
	await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
		localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi', 'obi']));
	}, mode);
	const host = await installRemoteMock(page, {
		tier: 't1',
		me: { principal_id: 'p-1', username: 'ada', is_admin: true },
		responses: {
			...seatResponses(),
			access_status: {
				tier: 't1',
				store: 'ok',
				principal: { principalId: 'p-1', username: 'ada', isAdmin: true },
				credential: { via: 'session', deviceId: null, tier: 'full' },
				caps: ['files', 'sessions', 'dispatch', 'approve', 'install', 'settings', 'secrets'],
				adminStrength: true,
				publicUrl: null,
				sharingEnabled: true,
				share: null,
			},
			services: EMPTY,
			service_key_test: { ok: true, account: 'kola-studio-bot', last4: 'Qx7A' },
			service_connect: CONNECTED,
			service_repos: {
				repos: ['kola-studio/docs', WEB, 'kola-studio/royalties', 'kola-studio/site'],
				more: false,
			},
			service_request: WHOLE,
			access_overview: ACCESS,
			access_key_log: { rows: [], nextBefore: null, last: [] },
			access_agents: { available: true, agents: [] },
			...responses,
		},
	});
	await page.goto(at, { waitUntil: 'domcontentloaded' });
	if (at === '/') {
		await expect(page.getByRole('textbox', { name: 'Address' })).toBeVisible({ timeout: MIN });
	}
	const sent = (cmd: string) => host.calls.filter((c) => c.cmd === cmd).map((c) => c.args);
	return { host, errors, heard, sent };
}

async function openGithub(page: Page) {
	const box = page.getByRole('textbox', { name: 'Address' });
	await box.fill('/settings/access?service=github');
	await box.press('Enter');
	await expect(page.locator('[data-github="ready"]')).toBeVisible();
}
/** Nothing wider than the page it is in. */
const sideways = (page: Page, of: string) =>
	page
		.locator(of)
		.first()
		.evaluate((el) =>
			Math.max(
				el.scrollWidth - el.clientWidth,
				document.documentElement.scrollWidth - document.documentElement.clientWidth
			)
		);

test('the owner connects GitHub with one key, which stays nowhere in the page', async ({
	page,
}, testInfo) => {
	const { host, errors, heard, sent } = await boot(page);
	await openGithub(page);
	await page.screenshot({ path: shotPath(testInfo, 'not-connected-dark.png') });
	await page.getByRole('button', { name: 'Connect GitHub' }).click();
	const dialog = page.getByRole('dialog', { name: 'Connect GitHub' });
	await page.evaluate((t) => navigator.clipboard.writeText(t), KEY);
	await dialog.getByLabel('Access token from GitHub').focus();
	await page.keyboard.press('Control+v');
	await page.evaluate(() => navigator.clipboard.writeText(''));
	await expect(dialog.getByText('It belongs to kola-studio-bot.')).toBeVisible();
	await page.screenshot({ path: shotPath(testInfo, 'connect-dark.png') });
	host.respond('services', CONNECTED);
	await dialog.getByRole('button', { name: 'Connect GitHub' }).click();
	await expect(page.getByText('Belongs to kola-studio-bot on GitHub')).toBeVisible();
	expect(sent('service_connect')).toEqual([{ key: KEY }]);

	const left = await page.evaluate(() =>
		[
			document.documentElement.outerHTML,
			...[...document.querySelectorAll('input')].map((i) => i.value),
			JSON.stringify({ ...localStorage }),
			JSON.stringify({ ...sessionStorage }),
			location.href,
		].join('\n')
	);
	expect(left).not.toContain('made_up_for_a_test');
	expect(heard.join('\n')).not.toContain('made_up_for_a_test');
	const elsewhere = host.calls.filter((c) => !/^service_(key_test|connect)$/.test(c.cmd));
	expect(JSON.stringify(elsewhere)).not.toContain('made_up_for_a_test');
	expect(errors).toEqual([]);
});

test('access is given to an agent in one project, from the keyboard', async ({
	page,
}, testInfo) => {
	const { host, sent } = await boot(page, { services: BUSY, service_give: BUSY });
	await openGithub(page);
	expect(await sideways(page, '[data-github]')).toBeLessThanOrEqual(0);
	await page.screenshot({ path: shotPath(testInfo, 'page-dark.png') });
	await page.getByRole('button', { name: 'Give access', exact: true }).press('Enter');
	const dialog = page.getByRole('dialog', { name: 'Give access to GitHub' });
	await dialog.getByLabel('Who', { exact: true }).selectOption({ label: '@scout, works for Tobi' });
	const find = dialog.getByLabel('Find or add a project');
	await find.fill('royal');
	await find.press('Enter');
	await expect(
		dialog.getByRole('button', { name: 'Take out kola-studio/royalties' })
	).toBeVisible();
	expect(sent('service_give')).toEqual([]);
	await page.screenshot({ path: shotPath(testInfo, 'give-dark.png') });
	await dialog.getByRole('button', { name: 'Give access' }).press('Enter');
	await expect(dialog).toHaveCount(0);
	expect(sent('service_give')).toEqual([
		{
			scope: 'agent',
			subject_id: 'p-2/scout',
			level: 'ask',
			repos: ['kola-studio/royalties'],
			ends_at: null,
			ask_before_deleting: false,
			ask_id: null,
		},
	]);

	host.respond('service_end', BUSY);
	await page.getByRole('button', { name: 'End Tobi’s access' }).press('Enter');
	const end = page.getByRole('dialog', { name: 'End Tobi’s access to GitHub?' });
	// Enter alone changes nothing.
	await expect(end.getByRole('button', { name: 'Keep it' })).toBeFocused();
	await page.screenshot({ path: shotPath(testInfo, 'end-dark.png') });
	await end.getByRole('button', { name: 'End access' }).press('Enter');
	await expect.poll(() => sent('service_end')).toEqual([{ scope: 'person', subject_id: 'p-2' }]);
	await expect(end).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'End Tobi’s access' })).toBeFocused();
});

test('a change that waits is read whole and answered under Needs you', async ({
	page,
}, testInfo) => {
	const { sent } = await boot(page, {
		services: BUSY,
		notifications_list: [NOTICE],
		service_answer: CONNECTED,
	});
	await page.getByTestId('needs-you-button').click();
	const row = page.locator('[data-needs-you-row="7"]');
	await expect(row.getByText(`PUT /repos/${WEB}/pulls/212/merge`)).toBeVisible();
	await page.screenshot({ path: shotPath(testInfo, 'needs-you-dark.png') });
	// No one-key answer.
	await row.focus();
	await page.keyboard.press('a');
	expect(sent('service_answer')).toEqual([]);
	await row.getByRole('button', { name: 'Always for this project' }).click();
	await expect(row).toContainText('From now on, @scout can merge pull requests');
	await page.screenshot({ path: shotPath(testInfo, 'always-dark.png') });
	await row.getByRole('button', { name: 'Back' }).click();
	await row.getByRole('button', { name: 'Allow once' }).click();
	await expect.poll(() => sent('service_answer')).toEqual([{ id: 'a1', answer: 'once' }]);
});

test('Access leads to it, and the page is whole in light and at phone width', async ({
	page,
}, testInfo) => {
	await boot(page, { services: BUSY }, 'light');
	await openGithub(page);
	await page.locator('[data-setting="github-who"]').scrollIntoViewIfNeeded();
	await page.screenshot({ path: shotPath(testInfo, 'page-light.png') });

	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto('/settings/access?service=github', { waitUntil: 'domcontentloaded' });
	await expect(page.locator('[data-github="ready"]')).toBeVisible({ timeout: MIN });
	await expect(page.getByRole('button', { name: 'Allow once' })).toBeVisible();
	expect(await sideways(page, '[data-github]')).toBeLessThanOrEqual(0);
	await page.screenshot({ path: shotPath(testInfo, 'page-phone-light.png') });
	await page.getByRole('button', { name: 'Give access', exact: true }).click();
	const dialog = page.getByRole('dialog', { name: 'Give access to GitHub' });
	await expect(dialog.getByLabel('Find or add a project')).toBeVisible();
	expect(await sideways(page, '[role="dialog"]')).toBeLessThanOrEqual(0);
	await page.screenshot({ path: shotPath(testInfo, 'give-phone-light.png') });
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);
	await page.getByRole('link', { name: 'All of Access' }).click();
	const card = page.locator('[data-setting="access-github"]');
	await expect(card.getByRole('link', { name: 'Open GitHub' })).toBeVisible();
	await expect(card).toContainText('You, 2 other people and 1 agent can use it.');
	expect(await sideways(page, '[data-setting="access-github"]')).toBeLessThanOrEqual(0);
	await page.screenshot({ path: shotPath(testInfo, 'access-phone-light.png') });
});

// ─── one agent, and one service ─────────────────────────────────────────────

const KNOWN = {
	available: true,
	agents: [
		{
			id: 'p-1/nightly',
			name: '@nightly',
			person_id: 'p-1',
			person: 'Ada',
			mine: true,
			stopped: null,
		},
		{
			id: 'p-2/scout',
			name: '@scout',
			person_id: 'p-2',
			person: 'Tobi',
			mine: false,
			stopped: null,
		},
	],
};
const SCOUT_STOPPED = {
	...KNOWN,
	agents: [
		KNOWN.agents[0],
		{
			...KNOWN.agents[1],
			stopped: { at: NOW - 2 * MIN, by: 'Ada', by_me: true, can_allow: true },
		},
	],
};
const aiKey = (name: string, last4: string, use: object) => ({
	name,
	last4,
	added_at: NOW - 3 * DAY,
	tested_at: NOW - 5 * MIN,
	use,
	state: 'working',
	state_at: NOW - 5 * MIN,
});
const own = { default: 'own', may_use_shared: true };
const ONE = {
	services: BUSY,
	access_agents: KNOWN,
	access_overview: {
		...ACCESS,
		keys: [...ACCESS.keys, { name: 'RESEND_API_KEY', reach: 'account', personId: 'p-2' }],
		people: [
			...ACCESS.people,
			{ ...ACCESS.people[0], id: 'p-2', name: 'tobi', me: false, agents: [] },
		],
	},
	ai_accounts: {
		available: true,
		can_manage: true,
		providers: {
			anthropic: { shared: aiKey('Studio key', '4kQ2', { kind: 'everyone' }), me: own },
			openai: {
				shared: aiKey('Codex key', '9aB1', {
					kind: 'chosen',
					people: ['p-3'],
					agents: ['p-1/nightly'],
				}),
				me: own,
			},
			openrouter: { shared: null, me: own },
		},
		people: [],
		agents: [],
	},
	spending_overview: {
		month: '2026-12',
		month_ends_at: NOW + 2 * DAY,
		now: NOW,
		can_manage: true,
		me: 'p-1',
		defaults: { person_usd: 80, agent_usd: 25 },
		total_usd: 21.3,
		people: [],
		agents: [
			{
				id: 'p-2/scout',
				name: '@scout',
				person_id: 'p-2',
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
	},
};

async function go(page: Page, to: string) {
	const box = page.getByRole('textbox', { name: 'Address' });
	await box.fill(to);
	await box.press('Enter');
}

test('one agent has a page of its own, where all its access is stopped at once', async ({
	page,
}, testInfo) => {
	const { host, errors, sent } = await boot(page, {
		...ONE,
		access_agent_stop: SCOUT_STOPPED,
		access_agent_allow: KNOWN,
	});
	await go(page, '/settings/access');
	const list = page.locator('[data-setting="access-agents"]');
	await list.scrollIntoViewIfNeeded();
	await page.screenshot({ path: shotPath(testInfo, 'agents-list-dark.png') });
	await list.getByRole('link', { name: 'Open @scout of Tobi' }).click();
	const agent = page.locator('[data-agent="ready"]');
	await expect(agent.getByRole('heading', { name: '@scout', level: 2 })).toBeVisible();
	await expect(agent).toContainText('RESEND_API_KEY');
	await expect(agent).toContainText('$21.30 of $25');
	expect(await sideways(page, '[data-agent]')).toBeLessThanOrEqual(0);
	await page.screenshot({ path: shotPath(testInfo, 'agent-dark.png') });
	await agent.getByRole('button', { name: 'Stop all access' }).press('Enter');
	const dialog = page.getByRole('dialog', { name: 'Stop all of @scout’s access?' });
	await expect(dialog).toContainText('Only you can allow it again.');
	await page.screenshot({ path: shotPath(testInfo, 'agent-stop-dark.png') });
	host.respond('access_agents', SCOUT_STOPPED);
	await dialog.getByRole('button', { name: 'Stop all access' }).click();
	await expect(agent.getByText('All of @scout’s access is stopped', { exact: true })).toBeVisible();
	await expect(dialog).toHaveCount(0);
	expect(sent('access_agent_stop')).toEqual([{ id: 'p-2/scout' }]);
	await page.screenshot({ path: shotPath(testInfo, 'agent-stopped-dark.png') });

	host.respond('access_agents', KNOWN);
	await agent.getByRole('button', { name: 'Allow it again' }).click();
	await expect(agent.getByRole('button', { name: 'Stop all access' })).toBeVisible();
	await agent.getByRole('link', { name: 'All of Access' }).click();
	await expect(page.getByRole('grid', { name: 'Who can use what' })).toBeVisible();
	expect(errors).toEqual([]);
});

test('an agent’s page fits a phone', async ({ page }, testInfo) => {
	await boot(page, { ...ONE, access_agents: SCOUT_STOPPED }, 'light');
	await go(page, '/settings/access?agent=p-2%2Fscout');
	const agent = page.locator('[data-agent="ready"]');
	await expect(agent).toContainText('RESEND_API_KEY');
	await page.screenshot({ path: shotPath(testInfo, 'agent-light.png') });
	await page.setViewportSize({ width: 390, height: 844 });
	expect(await sideways(page, '[data-agent]')).toBeLessThanOrEqual(0);
	await page.screenshot({ path: shotPath(testInfo, 'agent-phone.png') });
	await page.locator('[data-setting="agent-spending"]').scrollIntoViewIfNeeded();
	await page.screenshot({ path: shotPath(testInfo, 'agent-phone-lower.png') });
});

test('one service has a page of its own, with the key that is shared for it', async ({
	page,
}, testInfo) => {
	const { errors } = await boot(page, ONE);
	await go(page, '/settings/access');
	await page.getByRole('link', { name: 'Open OpenAI' }).click();
	const head = page.locator('[data-access-service="openai"]');
	await expect(head.getByRole('heading', { name: 'OpenAI' })).toBeVisible();
	await expect(page.locator('[data-setting="service-shared"]')).toContainText(
		'Chosen for 1 person and 1 agent.'
	);
	await expect(page.locator('[data-setting="access-services"]')).toContainText('OPENAI_API_KEY');
	await expect(page.getByText('RESEND_API_KEY')).toHaveCount(0);
	await expect(page.locator('[data-setting="access-log"]')).toHaveCount(0);
	await page.screenshot({ path: shotPath(testInfo, 'service-openai-dark.png') });
	await page.setViewportSize({ width: 390, height: 844 });
	await page.screenshot({ path: shotPath(testInfo, 'service-openai-phone.png') });
	expect(errors).toEqual([]);
});
