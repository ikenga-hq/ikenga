// App lock, end to end against the mocked host: nothing behind the lock can be
// reached, turning it on and off, and the lock screen itself in both looks.

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';

import {
	emitHostEvent,
	installTauriMock,
	invokedCommands,
	MOCK_APP_LOCK_LOCKED,
	MOCK_APP_LOCK_UNLOCKED,
	type MockResponses,
	seatResponses,
	setMockResponse,
} from './fixtures/tauri-mock';

type Mode = 'dark' | 'light';
const MIN = 60_000;

function shotPath(testInfo: TestInfo, name: string): string {
	const dir = process.env.IKENGA_E2E_SHOTS;
	return dir ? path.join(dir, name) : testInfo.outputPath(name);
}

const DEVICE = {
	deviceId: 'd-pixel',
	kind: 'paired',
	name: 'Pixel 9',
	platform: 'android',
	tier: 'dispatch',
	pairedAt: Date.now() - 86_400_000,
	lastSeenAt: Date.now() - MIN,
	lastSeenAddr: null,
	liveSockets: 0,
	thisDevice: false,
};

async function boot(page: Page, mode: Mode, responses: MockResponses = {}) {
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
	await installTauriMock(page, {
		responses: {
			...seatResponses(),
			access_devices_list: [DEVICE],
			access_status: { __error: 'store_unavailable: x' },
			...responses,
		},
	});
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	return errors;
}

async function go(page: Page, to: string) {
	await expect(page.getByRole('main')).toBeVisible({ timeout: MIN });
	const address = page.getByRole('textbox', { name: 'Address' });
	await address.fill(to);
	await address.press('Enter');
}

async function setLocked(page: Page, status: unknown) {
	await setMockResponse(page, 'app_lock_status', status);
	await emitHostEvent(page, 'app-lock://changed', null);
}

/** Text a screen reader could still read, or a control it could reach, that
 *  isn't part of the lock. */
async function reachableBehindLock(page: Page) {
	return page.evaluate(() => {
		const found: string[] = [];
		for (const el of document.body.querySelectorAll<HTMLElement>('*')) {
			if (el.closest('[data-app-lock]') || el.closest('[inert]')) continue;
			if (['SCRIPT', 'STYLE', 'TEMPLATE'].includes(el.tagName)) continue;
			const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent?.trim());
			el.focus();
			if (own || (document.activeElement === el && el !== document.body)) {
				found.push(`${el.tagName} ${el.textContent?.trim().slice(0, 40)}`);
			}
		}
		return found;
	});
}

test.describe('nothing behind the lock can be reached', () => {
	test('a dialog that was open: not read, not focused, not closed by typing or clicking', async ({
		page,
	}) => {
		const errors = await boot(page, 'dark');
		await go(page, '/settings/devices');
		await page.getByRole('button', { name: 'Remove Pixel 9' }).click();
		const dialog = page.locator('[data-state="devices-revoke"]');
		await expect(dialog).toBeVisible();

		await setLocked(page, MOCK_APP_LOCK_LOCKED);
		const lock = page.locator('[data-state="locked"]');
		await expect(lock).toBeVisible();
		expect(await reachableBehindLock(page)).toEqual([]);

		// The lock's own controls take the mouse, and neither a click nor Escape
		// gets through to what is under it.
		await lock.getByRole('heading', { name: 'Locked' }).click();
		const field = lock.getByLabel('PIN or passphrase');
		await field.click();
		await expect(field).toBeFocused();
		await page.keyboard.press('Escape');
		await setMockResponse(page, 'app_lock_unlock', {
			ok: true,
			error: null,
			status: MOCK_APP_LOCK_UNLOCKED,
		});
		await setMockResponse(page, 'app_lock_status', MOCK_APP_LOCK_UNLOCKED);
		await field.fill('2468');
		await lock.getByRole('button', { name: 'Unlock' }).click();
		await expect(lock).toHaveCount(0);

		// Everything is as it was left.
		await expect(dialog).toBeVisible();
		await dialog.getByRole('button', { name: 'Keep it' }).click();
		await expect(dialog).toHaveCount(0);
		await expect(page.locator('[inert]')).toHaveCount(0);
		expect((await invokedCommands(page)).map((c) => c.cmd)).not.toContain('access_device_revoke');
		expect(errors).toEqual([]);
	});

	test('a menu that was open, and anything added while locked', async ({ page }) => {
		const errors = await boot(page, 'dark');
		await go(page, '/settings/devices');
		await page.getByRole('button', { name: /What Pixel 9 may do/ }).click();
		await expect(page.getByRole('menu')).toBeVisible();
		await setLocked(page, MOCK_APP_LOCK_LOCKED);
		await expect(page.locator('[data-state="locked"]')).toBeVisible();
		// A message that arrives now lands on the page, not in the lock.
		await page.evaluate(() => {
			const toast = document.createElement('div');
			toast.setAttribute('role', 'status');
			toast.innerHTML = 'A private message <button>Open</button>';
			document.body.append(toast);
		});
		await expect.poll(() => reachableBehindLock(page)).toEqual([]);
		expect(errors).toEqual([]);
	});
});

for (const mode of ['dark', 'light'] as const) {
	test.describe(`app lock — ${mode}`, () => {
		test(`the settings, and turning it on (${mode})`, async ({ page }, testInfo) => {
			const off = { ...MOCK_APP_LOCK_UNLOCKED, secretSet: false, idleEnabled: false };
			const errors = await boot(page, mode, {
				app_lock_status: off,
				app_lock_set_secret: MOCK_APP_LOCK_UNLOCKED,
			});
			await go(page, '/settings/profile');
			const profile = page.locator('[data-state="profile"]');
			await profile.getByRole('button', { name: 'Turn on…' }).click();
			const dialog = page.getByRole('dialog', { name: 'Turn on app lock' });
			await dialog.getByLabel('PIN or passphrase').fill('246802');
			await dialog.getByLabel('Type it again').fill('24680');
			await page.keyboard.press('Enter');
			await expect(dialog.getByRole('alert')).toContainText('These don’t match');
			await expect(dialog.getByLabel('Type it again')).toBeFocused();
			await page.screenshot({ path: shotPath(testInfo, `applock-turn-on-${mode}.png`) });
			await dialog.getByLabel('Type it again').fill('246802');
			await setMockResponse(page, 'app_lock_status', MOCK_APP_LOCK_UNLOCKED);
			await page.keyboard.press('Enter');
			await expect(dialog).toHaveCount(0);
			await expect(profile.getByRole('button', { name: 'Lock now' })).toBeVisible();
			await expect(profile).toContainText('It isn’t a safe');
			await page.mouse.move(0, 0);
			await page.screenshot({ path: shotPath(testInfo, `applock-settings-${mode}.png`) });
			expect(errors).toEqual([]);
		});

		test(`the lock screen: a wait, and a forgotten code (${mode})`, async ({ page }, testInfo) => {
			const errors = await boot(page, mode, {
				app_lock_status: MOCK_APP_LOCK_LOCKED,
				app_lock_unlock: {
					ok: false,
					error: 'Wrong PIN. Wait 30 s before trying again.',
					status: { ...MOCK_APP_LOCK_LOCKED, retryInMs: 30_000 },
				},
			});
			const lock = page.locator('[data-state="locked"]');
			const field = lock.getByLabel('PIN or passphrase');
			await expect(field).toBeFocused({ timeout: MIN });
			await expect(page.locator('html')).toHaveAttribute('data-mode', mode);
			await page.screenshot({ path: shotPath(testInfo, `applock-locked-${mode}.png`) });
			await page.keyboard.type('1111');
			await page.keyboard.press('Enter');
			await expect(lock.getByRole('alert')).toContainText('Try again in 30 seconds.');
			await expect(field).toBeFocused();
			await expect(lock).not.toContainText('31 seconds');
			await page.screenshot({ path: shotPath(testInfo, `applock-wait-${mode}.png`) });

			// By keyboard alone: to the last control, in, and back out.
			await page.keyboard.press('Tab');
			await page.keyboard.press('Tab');
			await expect(lock.getByRole('button', { name: 'Forgot your code?' })).toBeFocused();
			await page.keyboard.press('Enter');
			await expect(lock.getByRole('heading', { name: 'Forgot your code?' })).toBeVisible();
			await expect(lock.getByRole('button', { name: 'Back' })).toBeFocused();
			await expect(lock).not.toContainText('app-lock.json');
			await page.screenshot({ path: shotPath(testInfo, `applock-forgot-${mode}.png`) });
			await page.keyboard.press('Escape');
			await expect(lock.getByRole('button', { name: 'Forgot your code?' })).toBeFocused();
			expect(errors).toEqual([]);
		});
	});
}
