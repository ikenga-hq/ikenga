// Keys for everyone, in a browser on a server with accounts: sharing
// it, what never leaves the page or stays in it, and what new work runs on.
//
// Screenshots go to `$AI_ACCOUNTS_SCREENSHOT_DIR` when set, else to the test
// output dir.

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';

import { installRemoteMock } from './fixtures/remote-mock';
import { MOCK_SEAT_PROJECT, type MockResponses, seatResponses } from './fixtures/tauri-mock';

const NOW = Date.now();
const MIN = 60_000;
const ME = { principal_id: 'p-1', username: 'ada', is_admin: true };
// All made up.
const KEY = 'sk-ant-api03-made-up-for-a-test-0000000000-4Q7A';
const OPENAI = 'sk-proj-made-up-for-a-test-00000000000000000000-7TXD';
const TOKEN = 'sk-ant-oat01-made-up-for-a-test-0000000000';

const none = { shared: null, me: { default: 'own', may_use_shared: false } };
const NONE = {
	available: true,
	can_manage: true,
	providers: { anthropic: none, openai: none, openrouter: none },
	people: [
		{ id: 'p-1', name: 'Ada' },
		{ id: 'p-2', name: 'Tobi' },
		{ id: 'p-3', name: 'Ngozi' },
	],
	agents: [
		{ id: 'p-1/nightly', name: '@nightly', person_id: 'p-1' },
		{ id: 'p-2/scout', name: '@scout', person_id: 'p-2' },
	],
};
const one = (name: string, last4: string, use: object = { kind: 'everyone' }) => ({
	me: { default: 'shared', may_use_shared: true },
	shared: {
		name,
		last4,
		added_at: NOW - 3 * 86_400_000,
		tested_at: NOW - 12 * MIN,
		use,
		state: 'working',
		state_at: NOW - 12 * MIN,
	},
});
const CLAUDE = one('Claude, Kola Studio', '4Q7A');
const SHARED = { ...NONE, providers: { ...NONE.providers, anthropic: CLAUDE } };
const ALL = {
	...NONE,
	providers: {
		anthropic: CLAUDE,
		openai: one('OpenAI, Kola Studio', '7TXD'),
		openrouter: one('OpenRouter, shared key', '9KLM', {
			kind: 'chosen',
			people: ['p-2'],
			agents: [],
		}),
	},
};
const line = (id: string, name: string, over: object = {}) => ({
	id,
	name,
	spent_usd: 0,
	unpriced_runs: 0,
	limit_usd: 80,
	limit_source: 'default',
	extra_usd: 0,
	state: 'ok',
	...over,
});
const SPENDING = {
	month: '2026-12',
	month_ends_at: NOW + 5 * 86_400_000,
	now: NOW,
	can_manage: true,
	me: 'p-1',
	defaults: { person_usd: 80, agent_usd: 25 },
	total_usd: 12.05,
	people: [line('p-1', 'Ada', { spent_usd: 12.05 }), line('p-2', 'Tobi')],
	agents: [],
	providers: [],
	own_sign_in_usd: 0,
	requests: [],
};
const SESSION = {
	id: 's1',
	engine_id: 'claude-code',
	title: 'Fix login redirect',
	cwd: MOCK_SEAT_PROJECT.root_path,
	project_id: MOCK_SEAT_PROJECT.id,
	model: null,
	mode: 'default',
	state: 'idle',
	error: null,
	started_at: null,
	last_seen_at: new Date(NOW - 4 * MIN).toISOString(),
	archived_at: null,
	account: 'shared',
};
const agent = (id: string, authed: boolean) => ({
	id,
	display: id,
	executable_path: `/usr/local/bin/${id}`,
	version: '2.1.0',
	authed,
	auth_hint: null,
	unavailable: null,
	capabilities: {},
});
const conversations = { workspace: { conversations: true } };

function shotPath(testInfo: TestInfo, name: string): string {
	const dir = process.env.AI_ACCOUNTS_SCREENSHOT_DIR;
	return dir ? path.join(dir, name) : testInfo.outputPath(name);
}

async function boot(
	page: Page,
	responses: MockResponses = {},
	mode: 'dark' | 'light' = 'dark',
	at = '/'
) {
	const heard: string[] = [];
	const errors: string[] = [];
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
		me: ME,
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
			settings_read_file: { effective: conversations, personal: conversations },
			detect_agents: [agent('claude-code', true), agent('codex', true), agent('opencode', false)],
			session_list: [],
			spending_overview: SPENDING,
			spending_set_limit: null,
			ai_accounts: NONE,
			ai_key_test: { ok: true, last4: '4Q7A' },
			ai_key_share: SHARED,
			...responses,
		},
	});
	await page.goto(at, { waitUntil: 'domcontentloaded' });
	if (at === '/') {
		await expect(page.getByRole('textbox', { name: 'Address' })).toBeVisible({ timeout: MIN });
	}
	const sent = (cmd: string) => host.calls.filter((c) => c.cmd === cmd).map((c) => c.args);
	return { host, heard, errors, sent };
}

async function open(page: Page, address: string) {
	const box = page.getByRole('textbox', { name: 'Address' });
	await box.fill(address);
	await box.press('Enter');
}
async function openAccounts(page: Page) {
	await open(page, '/settings/ai-accounts');
	await expect(page.locator('[data-ai-accounts="ready"]')).toBeVisible();
}
const keyBox = (page: Page) => page.getByLabel(/^Key from /);
/** A real paste, from the keyboard. The clipboard is emptied after it. */
async function paste(page: Page, text: string) {
	await page.evaluate((t) => navigator.clipboard.writeText(t), text);
	await keyBox(page).focus();
	await page.keyboard.press('Control+v');
	await page.evaluate(() => navigator.clipboard.writeText(''));
}
/** Everywhere in the page that something pasted could have been left. */
const leftBehind = (page: Page) =>
	page.evaluate(async () => {
		const out = [
			document.documentElement.outerHTML,
			...[...document.querySelectorAll('input, textarea')].map(
				(el) => (el as HTMLInputElement).value
			),
			JSON.stringify({ ...localStorage }),
			JSON.stringify({ ...sessionStorage }),
			location.href,
			JSON.stringify(history.state),
			document.cookie,
			...performance.getEntriesByType('resource').map((e) => e.name),
		];
		for (const { name } of await indexedDB.databases()) {
			const db = await new Promise<IDBDatabase>((done, fail) => {
				const r = indexedDB.open(name as string);
				r.onsuccess = () => done(r.result);
				r.onerror = () => fail(r.error);
			});
			for (const store of db.objectStoreNames) {
				const rows = await new Promise<unknown[]>((done, fail) => {
					const r = db.transaction(store).objectStore(store).getAll();
					r.onsuccess = () => done(r.result);
					r.onerror = () => fail(r.error);
				});
				out.push(JSON.stringify(rows));
			}
			db.close();
		}
		return out.join('\n');
	});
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

test('the owner shares one key, and nothing of it stays in the page', async ({
	page,
}, testInfo) => {
	const { host, heard, errors, sent } = await boot(page);
	await openAccounts(page);
	await page.getByRole('button', { name: 'Share a Claude key' }).click();
	await page.getByLabel('Name', { exact: true }).fill('Claude, Kola Studio');
	await expect(keyBox(page)).toHaveAttribute('type', 'password');
	await paste(page, KEY);
	await expect(page.getByText('Tested just now, and it works')).toBeVisible();
	expect(sent('ai_key_test')).toEqual([{ provider: 'anthropic', key: KEY }]);
	expect(await leftBehind(page)).not.toContain('made-up-for-a-test');

	// The limits that are set, and one of them changed.
	await expect(page.getByLabel('Each person')).toHaveValue('80');
	await page.getByLabel('Each agent').fill('20');
	await page.screenshot({ path: shotPath(testInfo, 'share-desktop-dark.png') });
	host.respond('ai_accounts', SHARED);
	await page.getByRole('button', { name: 'Share with everyone' }).click();
	await expect(page.getByText('Who can use it', { exact: true })).toBeVisible();
	await expect(page.locator('[data-ai-accounts]')).toContainText('4Q7A');
	expect(sent('spending_set_limit')).toEqual([
		{ scope: 'agent', subject_id: null, limit: { kind: 'amount', usd: 20 } },
	]);
	expect(sent('ai_key_share')).toEqual([
		{
			provider: 'anthropic',
			name: 'Claude, Kola Studio',
			key: KEY,
			use: { kind: 'everyone' },
		},
	]);

	expect(await leftBehind(page)).not.toContain('made-up-for-a-test');
	expect(heard.join('\n')).not.toContain('made-up-for-a-test');
	const elsewhere = host.calls.filter((c) => !/^ai_key_(test|share)$/.test(c.cmd));
	expect(JSON.stringify(elsewhere)).not.toContain('made-up-for-a-test');
	expect(errors).toEqual([]);
});

test('a subscription token is refused before anything is sent', async ({ page }, testInfo) => {
	const { host, heard } = await boot(page);
	await openAccounts(page);
	await page.getByRole('button', { name: 'Share a Claude key' }).click();
	await paste(page, TOKEN);
	const why = page.getByRole('alert').filter({ hasText: 'This one can’t be shared' });
	await expect(why).toBeVisible();
	await why.scrollIntoViewIfNeeded();
	await page.screenshot({ path: shotPath(testInfo, 'wrong-token-desktop-dark.png') });
	await page.getByRole('button', { name: 'Share with everyone' }).click();
	expect(JSON.stringify(host.calls)).not.toContain('sk-ant');
	expect(await leftBehind(page)).not.toContain('made-up-for-a-test');
	expect(heard.join('\n')).not.toContain('made-up-for-a-test');
});

test('who can use it is changed, and sharing stops after a question, from the keyboard', async ({
	page,
}, testInfo) => {
	const chosen = { kind: 'chosen', people: ['p-2'], agents: ['p-1/nightly'] };
	const { sent } = await boot(page, {
		ai_accounts: SHARED,
		ai_key_change: {
			...NONE,
			providers: { ...NONE.providers, anthropic: one('Claude, Kola Studio', '4Q7A', chosen) },
		},
		ai_key_stop: NONE,
	});
	await openAccounts(page);
	await page.getByRole('button', { name: 'Change who can use it' }).press('Enter');
	const dialog = page.getByRole('dialog');
	await dialog.getByRole('radio', { name: /Only the people/ }).check();
	await dialog.getByRole('checkbox', { name: 'Tobi', exact: true }).press('Space');
	await dialog.getByRole('checkbox', { name: /@nightly/ }).press('Space');
	await page.screenshot({ path: shotPath(testInfo, 'who-desktop-dark.png') });
	await dialog.getByRole('button', { name: 'Save' }).press('Enter');
	await expect(dialog).toHaveCount(0);
	expect(sent('ai_key_change')).toEqual([{ provider: 'anthropic', use: chosen }]);

	await page.getByRole('button', { name: 'Stop sharing' }).press('Enter');
	await expect(dialog).toContainText('in the middle of an answer');
	// Enter alone changes nothing.
	await expect(dialog.getByRole('button', { name: 'Keep sharing' })).toBeFocused();
	await page.screenshot({ path: shotPath(testInfo, 'stop-desktop-dark.png') });
	expect(sent('ai_key_stop')).toEqual([]);
	await dialog.getByRole('button', { name: 'Stop sharing' }).press('Enter');
	await expect(page.getByRole('button', { name: 'Share a Claude key' })).toBeVisible();
	expect(sent('ai_key_stop')).toEqual([{ provider: 'anthropic' }]);
});

test('a key for Codex is shared next to the one for Claude, and Codex runs on it', async ({
	page,
}, testInfo) => {
	const { host, sent, errors } = await boot(page, {
		ai_accounts: SHARED,
		ai_key_test: { ok: true, last4: '7TXD' },
		ai_key_share: ALL,
		detect_agents: [agent('claude-code', true), agent('codex', false), agent('opencode', false)],
		session_create: { ...SESSION, id: 's2', engine_id: 'codex' },
	});
	await openAccounts(page);
	await page.screenshot({ path: shotPath(testInfo, 'one-desktop-dark.png') });
	await page.getByRole('button', { name: 'Share an OpenAI key' }).click();
	await expect(page.getByText('An alert alone stops nothing', { exact: false })).toBeVisible();
	await paste(page, OPENAI);
	await expect(page.getByText('Tested just now, and it works')).toBeVisible();
	await page.screenshot({ path: shotPath(testInfo, 'share-openai-desktop-dark.png') });
	host.respond('ai_accounts', ALL);
	await page.getByRole('button', { name: 'Share with everyone' }).click();
	const openai = page.getByRole('region', { name: 'OpenAI, Kola Studio' });
	await expect(openai).toContainText('7TXD');
	expect(sent('ai_key_share')).toMatchObject([{ provider: 'openai', key: OPENAI }]);
	expect(await leftBehind(page)).not.toContain('made-up-for-a-test');
	await page.screenshot({ path: shotPath(testInfo, 'all-desktop-dark.png') });
	await page.getByRole('heading', { name: 'How shared keys work' }).scrollIntoViewIfNeeded();
	await page.screenshot({ path: shotPath(testInfo, 'all-end-desktop-dark.png') });

	const explorer = page.getByRole('navigation', { name: 'Explorer sidebar' });
	await explorer.getByTitle('New session: a conversation or a terminal').click();
	const main = page.getByRole('main');
	await main.getByLabel('Engine').selectOption({ label: 'Codex' });
	await expect(main.getByLabel('Runs on')).toHaveValue('shared');
	await main.getByRole('combobox', { name: /message/i }).fill('Look at this');
	await page.keyboard.press('Enter');
	await expect.poll(() => sent('session_create')).toHaveLength(1);
	expect(sent('session_create')[0]).toMatchObject({ engineId: 'codex', account: 'shared' });
	expect(errors).toEqual([]);
});

test('a new conversation and a new terminal say what they run on', async ({ page }, testInfo) => {
	const { sent } = await boot(page, {
		ai_accounts: SHARED,
		session_list: [SESSION],
		session_create: { ...SESSION, id: 's2', account: 'own' },
	});
	const explorer = page.getByRole('navigation', { name: 'Explorer sidebar' });
	await explorer.getByTitle('New session: a conversation or a terminal').click();
	const runsOn = page.getByRole('main').getByLabel('Runs on');
	await expect(runsOn).toHaveValue('shared');
	await expect(page.getByText('You have $67.95 left of your limit this month.')).toBeVisible();
	await page.screenshot({ path: shotPath(testInfo, 'new-conversation-desktop-dark.png') });
	// No key for Codex is shared, so there it has no such choice.
	await page.getByLabel('Engine').selectOption({ label: 'Codex' });
	await expect(runsOn).toHaveCount(0);
	await page.getByLabel('Engine').selectOption('claude-code');
	await runsOn.selectOption({ label: 'Your own Claude sign-in' });
	await page
		.getByRole('main')
		.getByRole('combobox', { name: /message/i })
		.fill('Look at this');
	await page.keyboard.press('Enter');
	await expect.poll(() => sent('session_create')).toHaveLength(1);
	expect(sent('session_create')[0]).toMatchObject({ engineId: 'claude-code', account: 'own' });

	await explorer.getByTitle('New session: a conversation or a terminal').click();
	await page.getByRole('radio', { name: 'Terminal' }).click();
	await expect(runsOn).toHaveValue('shared');
	await page.screenshot({ path: shotPath(testInfo, 'new-terminal-desktop-dark.png') });
	await page.getByRole('button', { name: 'Open terminal' }).click();
	await expect.poll(() => sent('pty_spawn').length).toBeGreaterThan(0);
	expect(sent('pty_spawn').at(-1)).toMatchObject({ account: 'shared' });
});

test('a conversation says which one it runs on, and stops at the limit', async ({
	page,
}, testInfo) => {
	const events = [
		{ type: 'turn_started', turn_id: 't1' },
		{ type: 'user_message', client_id: 'c', content: [{ type: 'text', text: 'Look at this' }] },
		{
			type: 'turn_ended',
			turn_id: 't1',
			reason: 'error',
			error:
				"API Error: 402 You've reached the spending limit for this month ($80.00). The owner has been asked for more.",
		},
	];
	await boot(page, { ai_accounts: SHARED, session_list: [SESSION] });
	await page.routeWebSocket(/\/ws\/chat\//, (ws) =>
		ws.onMessage((m) => {
			if (!String(m).includes('attach')) return;
			ws.send(
				JSON.stringify({
					type: 'hello',
					epoch: 'e',
					first_seq: 1,
					last_seq: events.length,
					after_seq: 0,
					turn_started_at: null,
					controller: 'conversation',
					session: SESSION,
					capabilities: { modes: ['default'], images: true },
					can: { send: true, set_mode: true, reason: null },
				})
			);
			events.forEach((event, i) => {
				ws.send(JSON.stringify({ type: 'event', seq: i + 1, time: NOW, event }));
			});
		})
	);
	const explorer = page.getByRole('navigation', { name: 'Explorer sidebar' });
	await explorer.getByRole('button', { name: /Fix login redirect/ }).click();
	const main = page.getByRole('main');
	await expect(main.getByText(/shared key/).first()).toBeVisible();
	await page.screenshot({ path: shotPath(testInfo, 'conversation-desktop-dark.png') });
	await main.getByRole('button', { name: 'See spending' }).click();
	await expect(page.locator('[data-spending="ready"]')).toBeVisible();
});

test('a linked phone can choose too, with a finger', async ({ page }, testInfo) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await boot(
		page,
		{
			ai_accounts: SHARED,
			access_status: {
				tier: 't1',
				store: 'ok',
				principal: { principalId: 'p-1', username: 'ada', isAdmin: false },
				credential: { via: 'device', deviceId: 'd', tier: 'approve' },
				caps: ['files', 'sessions', 'dispatch', 'approve'],
				adminStrength: false,
				publicUrl: null,
				sharingEnabled: true,
				share: null,
			},
		},
		'light',
		'/remote?view=chats'
	);
	await page.getByRole('tab', { name: 'Chats' }).click({ timeout: MIN });
	await page.getByRole('button', { name: /New/ }).first().click();
	const runsOn = page.getByLabel('Runs on');
	await expect(runsOn).toHaveValue('shared');
	const box = await runsOn.boundingBox();
	expect(box?.height).toBeGreaterThanOrEqual(44);
	expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
	await page.screenshot({ path: shotPath(testInfo, 'new-conversation-390-light.png') });
});

for (const mode of ['light', 'dark'] as const) {
	test(`everything fits a phone's width (${mode})`, async ({ page }, testInfo) => {
		const { host } = await boot(page, {}, mode);
		const shot = (name: string) =>
			page.screenshot({ path: shotPath(testInfo, `${name}-${mode}.png`) });
		const fits = async (of = '[data-ai-accounts]') =>
			expect(await sideways(page, of)).toBeLessThanOrEqual(0);
		await openAccounts(page);
		await shot('none-desktop');
		await page.setViewportSize({ width: 390, height: 844 });
		await fits();
		await shot('none-390');
		await page.getByRole('button', { name: 'Share a Claude key' }).click();
		await paste(page, KEY);
		await expect(page.getByText('Tested just now, and it works')).toBeVisible();
		await fits();
		await shot('share-390');
		await page.getByRole('radio', { name: /Only the people/ }).check();
		await page.getByRole('button', { name: /^Share with/ }).scrollIntoViewIfNeeded();
		await fits();
		await shot('share-end-390');
		host.respond('ai_accounts', SHARED);
		await page.getByRole('radio', { name: /^Everyone/ }).check();
		await page.getByRole('button', { name: 'Share with everyone' }).click();
		await expect(page.getByText('Who can use it', { exact: true })).toBeVisible();
		await page.locator('[data-ai-accounts]').scrollIntoViewIfNeeded();
		await fits();
		await shot('shared-390');
		await page.getByRole('button', { name: 'Stop sharing' }).click();
		await fits('[role="dialog"]');
		await shot('stop-390');
		await page.getByRole('button', { name: 'Keep sharing' }).click();
		host.respond('ai_accounts', ALL);
		await page.reload({ waitUntil: 'domcontentloaded' });
		await openAccounts(page);
		await expect(page.getByRole('region', { name: 'OpenRouter, shared key' })).toBeVisible();
		await fits();
		await shot('all-390');
		await page.setViewportSize({ width: 1440, height: 900 });
		await shot('all-desktop');
	});
}
