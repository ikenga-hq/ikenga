// The pages opened outside the app (signing in, an access token, an invitation,
// pairing) and what shows when the connection or the access ends, in both looks
// and at a phone's width.

import path from 'node:path';
import { expect, type Page, type TestInfo, test, type WebSocketRoute } from '@playwright/test';

import { installRemoteMock, type RemoteMockOptions } from './fixtures/remote-mock';
import { installTauriMock, seatResponses } from './fixtures/tauri-mock';

type Mode = 'dark' | 'light';
const MIN = 60_000;
const PHONE = { width: 390, height: 844 };

function shotPath(testInfo: TestInfo, name: string): string {
	const dir = process.env.IKENGA_E2E_SHOTS;
	return dir ? path.join(dir, name) : testInfo.outputPath(name);
}

const ME = {
	principal_id: '0b4f2c9e-7d1a-4e3b-9c8f-2a6d5e1f0c37',
	username: 'lena',
	is_admin: false,
};
const STATUS = {
	tier: 't1',
	store: 'ok',
	principal: { principalId: ME.principal_id, username: 'lena', isAdmin: false },
	credential: { via: 'session', deviceId: null, tier: 'full' },
	caps: ['files', 'sessions', 'dispatch', 'approve', 'install', 'settings', 'secrets'],
	adminStrength: true,
	publicUrl: null,
	sharingEnabled: true,
	share: null,
};

async function setUp(page: Page, mode: Mode, opts: RemoteMockOptions) {
	const errors: string[] = [];
	page.on('pageerror', (e) => errors.push(e.message));
	await page.emulateMedia({ colorScheme: mode });
	await page.addInitScript((m) => {
		localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi']));
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({
				state: {
					theme: 'A',
					mode: m,
					density: 'comfortable',
					tintStrength: 'subtle',
					workspace: 'project',
				},
				version: 2,
			})
		);
	}, mode);
	const mock = await installRemoteMock(page, {
		...opts,
		responses: { ...seatResponses(), access_status: STATUS, ...opts.responses },
	});
	return { errors, mock };
}

/** The names a screen reader is given, from the browser's own tree. */
async function heard(page: Page): Promise<string[]> {
	const cdp = await page.context().newCDPSession(page);
	const { nodes } = await cdp.send('Accessibility.getFullAXTree');
	await cdp.detach();
	return nodes
		.filter((n) => !n.ignored && ['textbox', 'button', 'dialog', 'radio'].includes(n.role?.value))
		.map((n) => String(n.name?.value ?? ''));
}

/** Both widths, and nothing cut off sideways, too small or too faint. */
async function look(page: Page, testInfo: TestInfo, name: string) {
	const wide = page.viewportSize();
	await page.screenshot({ path: shotPath(testInfo, `${name}.png`) });
	await page.setViewportSize(PHONE);
	const found = await page.evaluate(() => {
		const root = document.querySelector('[data-page-cover]') ?? document.body;
		const small = [...root.querySelectorAll('*')].filter(
			(n) =>
				[...n.childNodes].some((c) => c.nodeType === 3 && c.textContent?.trim()) &&
				Number.parseFloat(getComputedStyle(n).fontSize) < 12
		);
		return {
			sideways: document.documentElement.scrollWidth > window.innerWidth,
			small: small.length,
		};
	});
	expect(found, name).toEqual({ sideways: false, small: 0 });
	await page.screenshot({ path: shotPath(testInfo, `${name}-phone.png`) });
	if (wide) await page.setViewportSize(wide);
}

const TOKEN = 'iki1.01890a5d-ac96-774b-bcce-b302099a8057.c2VjcmV0';
const INVITE = {
	ok: true,
	project_name: 'royalti-co',
	owner_username: 'ada',
	role: 'reviewer',
	scope: 'project',
	expires_at: Date.now() + 86_400_000,
	member_expires_at: Date.now() + 20 * 86_400_000,
	allow_new_account: true,
};

for (const mode of ['dark', 'light'] as const) {
	test(`signing in: labelled, one answer for a wrong name or password (${mode})`, async ({
		page,
	}, testInfo) => {
		const { errors } = await setUp(page, mode, { tier: 't1', me: null });
		let status = 401;
		await page.route('**/auth/login', (route) =>
			route.fulfill({ status, headers: status === 429 ? { 'retry-after': '30' } : {}, json: {} })
		);
		await page.goto('/', { waitUntil: 'domcontentloaded' });
		await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible({ timeout: MIN });
		await expect(page.locator('html')).toHaveAttribute('data-mode', mode);
		await expect(page.getByLabel('Username')).toBeFocused();
		await page.keyboard.type('lena');
		await page.keyboard.press('Tab');
		await page.keyboard.type('wrong password');
		await page.keyboard.press('Enter');
		await expect(page.getByRole('alert')).toHaveText('Wrong username or password.');
		await expect(page.getByLabel('Password')).toBeFocused();
		await look(page, testInfo, `sign-in-${mode}`);

		status = 429;
		await page.keyboard.type('again');
		await page.keyboard.press('Enter');
		await expect(page.getByRole('alert')).toHaveText('Too many tries. Try again in 30 seconds.');
		await expect(page.getByRole('button', { name: /^Wait \d+ seconds$/ })).toBeVisible();
		await look(page, testInfo, `sign-in-wait-${mode}`);

		await page.getByRole('button', { name: 'Pair with a code instead' }).click();
		await expect(page.getByLabel('Code')).toBeFocused();
		await look(page, testInfo, `pair-code-${mode}`);
		expect(errors).toEqual([]);
	});

	test(`a session that ends: nothing of the app can be reached (${mode})`, async ({
		page,
	}, testInfo) => {
		const { errors } = await setUp(page, mode, { tier: 't1', me: ME });
		await page.goto('/', { waitUntil: 'domcontentloaded' });
		const address = page.getByRole('textbox', { name: 'Address' });
		await expect(address).toBeVisible({ timeout: MIN });
		await page.keyboard.press('Control+k');
		await expect(page.getByRole('dialog')).toBeVisible();
		await page.route('**/api/rpc', (route) =>
			route.fulfill({ status: 401, json: { ok: false, error: 'Unauthorized' } })
		);
		await page.evaluate(
			() => (window as { __noop?: unknown }) && window.dispatchEvent(new Event('focus'))
		);
		await expect(page.getByRole('heading', { name: 'Sign in again' })).toBeVisible({
			timeout: MIN,
		});
		await expect(page.getByLabel('Username')).toHaveValue('lena');
		await expect(page.getByLabel('Password')).toBeFocused();
		await look(page, testInfo, `sign-in-again-${mode}`);
		expect(await heard(page)).toEqual([
			'Username',
			'Password',
			'Sign in',
			'Pair with a code instead',
		]);
		await page.keyboard.press('Control+k');
		for (let i = 0; i < 8; i++) {
			await page.keyboard.press('Tab');
			const where = await page.evaluate(() => {
				const el = document.activeElement;
				return el === document.body || !!el?.closest('[data-page-cover]');
			});
			expect(where, `Tab ${i + 1}`).toBe(true);
		}
		expect(errors).toEqual([]);
	});

	test(`an access token: first visit, refused, not reached (${mode})`, async ({
		page,
	}, testInfo) => {
		const { errors } = await setUp(page, mode, { tier: 't0' });
		let answer: 'refuse' | 'gone' = 'refuse';
		await page.route('**/api/rpc', (route) =>
			answer === 'gone'
				? route.abort('connectionrefused')
				: route.fulfill({ status: 401, json: { ok: false, error: 'Unauthorized' } })
		);
		await page.goto('/', { waitUntil: 'domcontentloaded' });
		await expect(page.getByRole('heading', { name: 'Pair this browser' })).toBeVisible({
			timeout: MIN,
		});
		await page.getByRole('button', { name: 'Use the access token instead' }).click();
		await expect(page.getByRole('heading', { name: 'Connect to Ikenga' })).toBeVisible();
		await page.getByLabel('Access token').fill('old-token');
		await page.keyboard.press('Enter');
		await expect(page.getByRole('alert')).toHaveText('That token wasn’t accepted.');
		await look(page, testInfo, `token-${mode}`);
		answer = 'gone';
		await page.getByLabel('Access token').press('Enter');
		await expect(page.getByRole('alert')).toContainText('Couldn’t reach 127.0.0.1');
		expect(errors).toEqual([]);
	});

	test(`an invitation: a new account, a name in use, and one that doesn’t work (${mode})`, async ({
		page,
	}, testInfo) => {
		const { errors } = await setUp(page, mode, { tier: 't1', me: null });
		let dead = false;
		await page.route('**/access/invite/inspect', (route) =>
			dead
				? route.fulfill({ status: 410, json: { ok: false, error: 'gone' } })
				: route.fulfill({ json: INVITE })
		);
		await page.route('**/access/invite/accept', (route) =>
			route.fulfill({
				status: 409,
				json: { ok: false, error: 'conflict', message: 'an account named `lena` already exists' },
			})
		);
		await page.goto(`/remote/invite#t=${TOKEN}`, { waitUntil: 'domcontentloaded' });
		await expect(page.getByRole('heading', { name: 'Join royalti-co' })).toBeVisible({
			timeout: MIN,
		});
		expect(page.url()).not.toContain('iki1');
		await expect(page.getByText(/^ada invited you as a Reviewer/)).toBeVisible();
		await expect(page.getByRole('radio', { name: 'Make an account' })).toBeChecked();
		await page.getByLabel('Username').fill('lena');
		await page.getByLabel('Password').fill('correct horse battery');
		await look(page, testInfo, `invite-${mode}`);
		await page.keyboard.press('Enter');
		await expect(page.getByRole('alert')).toHaveText('That name isn’t available. Choose another.');
		await expect(page.getByLabel('Username')).toBeFocused();
		await look(page, testInfo, `invite-name-${mode}`);
		dead = true;
		await page.evaluate((t) => window.location.assign(`/remote/invite?again=1#t=${t}`), TOKEN);
		await expect(
			page.getByRole('heading', { name: 'This invitation doesn’t work any more' })
		).toBeVisible({ timeout: MIN });
		await look(page, testInfo, `invite-dead-${mode}`);
		expect(errors).toEqual([]);
	});

	test(`an invitation, signed in: one button (${mode})`, async ({ page }, testInfo) => {
		const { errors } = await setUp(page, mode, { tier: 't1', me: ME });
		await page.route('**/access/invite/inspect', (route) => route.fulfill({ json: INVITE }));
		await page.goto(`/remote/invite#t=${TOKEN}`, { waitUntil: 'domcontentloaded' });
		const join = page.getByRole('button', { name: 'Join as lena' });
		await expect(join).toBeVisible({ timeout: MIN });
		await expect.poll(() => heard(page)).toEqual(['Join as lena']);
		await look(page, testInfo, `invite-signed-in-${mode}`);
		expect(errors).toEqual([]);
	});

	test(`pairing this browser: the code, and one that didn’t work (${mode})`, async ({
		page,
	}, testInfo) => {
		const { errors } = await setUp(page, mode, { tier: 't0' });
		await page.route('**/access/pair/hello', (route) =>
			route.fulfill({ status: 404, json: { ok: false, error: 'pair_failed' } })
		);
		await page.goto('/remote/pair#c=K7P42Q', { waitUntil: 'domcontentloaded' });
		await expect(page.getByRole('textbox', { name: 'Code' })).toHaveValue('K7P-42Q', {
			timeout: MIN,
		});
		await look(page, testInfo, `pair-${mode}`);
		await page.getByRole('button', { name: 'Pair', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'That code didn’t work' })).toBeVisible();
		await look(page, testInfo, `pair-failed-${mode}`);
		expect(errors).toEqual([]);
	});

	test(`the server can’t be reached when Ikenga opens (${mode})`, async ({ page }, testInfo) => {
		const { errors } = await setUp(page, mode, { tier: 't0' });
		await page.route('**/api/rpc', (route) => route.fulfill({ status: 502, body: 'bad gateway' }));
		await page.goto('/', { waitUntil: 'domcontentloaded' });
		await expect(page.getByRole('heading', { name: 'Couldn’t reach 127.0.0.1' })).toBeVisible({
			timeout: MIN,
		});
		await look(page, testInfo, `unreachable-${mode}`);
		expect(errors).toEqual([]);
	});

	test(`the connection drops: reconnecting, one try at a time, offline (${mode})`, async ({
		page,
	}, testInfo) => {
		const { errors } = await setUp(page, mode, { tier: 't1', me: ME });
		const open: WebSocketRoute[] = [];
		let up = true;
		await page.routeWebSocket(/\/ws\/events/, (ws) => {
			open.push(ws);
			if (!up) void ws.close({ code: 1012 });
		});
		await page.goto('/', { waitUntil: 'domcontentloaded' });
		await expect(page.getByRole('textbox', { name: 'Address' })).toBeVisible({ timeout: MIN });
		await expect.poll(() => open.length).toBeGreaterThan(0);
		const line = page.getByTestId('connection-banner');
		await expect(line).toHaveCount(0);
		up = false;
		for (const ws of [...open]) await ws.close({ code: 1012 });
		await expect(line).toContainText('Reconnecting.', { timeout: 15_000 });
		await expect(line).toContainText(/Trying again in \d+ s\./, { timeout: 15_000 });
		await page.screenshot({ path: shotPath(testInfo, `reconnecting-${mode}.png`) });
		up = true;
		const before = open.length;
		const tryNow = page.getByRole('button', { name: 'Try now' });
		await tryNow.click();
		await expect(line).toHaveCount(0, { timeout: 15_000 });
		expect(open.length - before).toBe(1);

		await page.context().setOffline(true);
		await expect(line).toContainText('You’re offline.');
		await page.screenshot({ path: shotPath(testInfo, `offline-${mode}.png`) });
		await page.context().setOffline(false);
		await expect(line).toHaveCount(0);
		expect(errors).toEqual([]);
	});

	test(`someone else’s project: whose it is, then the access ends (${mode})`, async ({
		page,
	}, testInfo) => {
		const { errors } = await setUp(page, mode, { tier: 't1', me: ME });
		await page.addInitScript(() => {
			sessionStorage.setItem(
				'ikenga_share',
				JSON.stringify({
					projectKey: '01890a5d-ac96-774b-bcce-b302099a8057/harbour-site',
					projectId: 'harbour-site',
					projectName: 'harbour-site',
					ownerUsername: 'mina',
					role: 'reviewer',
					scope: 'project',
				})
			);
		});
		await page.goto('/', { waitUntil: 'domcontentloaded' });
		const strip = page.getByRole('region', { name: 'Shared project' });
		await expect(strip).toContainText('Shared by mina. You’re a Reviewer.', { timeout: MIN });
		await expect(page.getByRole('textbox', { name: 'Address' })).toBeVisible();
		await page.screenshot({ path: shotPath(testInfo, `shared-${mode}.png`) });

		await page.route('**/api/rpc', (route) =>
			route.request().headers()['x-ikenga-share']
				? route.fulfill({
						status: 404,
						json: { ok: false, error: 'not_found: no such shared project', code: 'not_found' },
					})
				: route.fallback()
		);
		const address = page.getByRole('textbox', { name: 'Address' });
		await address.fill('/settings/members');
		await address.press('Enter');
		await expect(
			page.getByRole('heading', { name: 'You no longer have access to harbour-site' })
		).toBeVisible({ timeout: MIN });
		const cover = page.locator('[data-page-cover]');
		await expect(cover.getByRole('button', { name: 'Back to my projects' })).toBeFocused();
		expect(await heard(page)).toEqual(['Back to my projects']);
		await look(page, testInfo, `share-ended-${mode}`);
		expect(errors).toEqual([]);
	});
}

test('in the desktop app, an invitation page names no address and leads back', async ({ page }) => {
	await installTauriMock(page);
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	const address = page.getByRole('textbox', { name: 'Address' });
	await expect(address).toBeVisible({ timeout: MIN });
	await address.fill('/remote/invite');
	await address.press('Enter');
	const cover = page.locator('[data-page-cover]');
	await expect(cover).toContainText('Ikenga on this computer');
	await cover.getByRole('button', { name: 'Open Ikenga' }).click();
	await expect(cover).toHaveCount(0, { timeout: MIN });
	await expect(address).toBeVisible({ timeout: MIN });
});
