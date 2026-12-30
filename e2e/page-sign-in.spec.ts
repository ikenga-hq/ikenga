// The key of a package's web page: whether it stays signed in.

import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import {
	installTauriMock,
	invokedCommands,
	MOCK_KERNEL_STATUS,
	setMockResponse,
} from './fixtures/tauri-mock';

const ID = 'com.e2e.demo';
const MADE = { webviewLabel: 'x', waits: null };

async function open(page: Page, waits: object | null, mode = 'dark') {
	await page.emulateMedia({ colorScheme: mode as 'dark', reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
	}, mode);
	const entry = { pkg_id: ID, path: '/', kind: 'webview', source: 'https://artists.example.com' };
	await installTauriMock(page, {
		responses: {
			pkg_kernel_status: {
				...MOCK_KERNEL_STATUS,
				registries: {
					...MOCK_KERNEL_STATUS.registries,
					ui_routes: { entries: [{ ...entry, virtual_path: `pkg://${ID}/` }] },
				},
			},
			pkg_webview_create: waits ? { webviewLabel: null, waits } : MADE,
			pkg_webview_destroy: null,
			pkg_webview_set_rect: null,
			pkg_webview_clear_session: null,
			pkg_webview_sign_in: { choice: 'stay', canChoose: true },
			pkg_webview_sign_in_choose: null,
			pkg_webview_sign_in_answer: null,
		},
	});
	await page.goto(`/pkg/${ID}`);
}
const shot = (page: Page, name: string, fallback: string) =>
	page.screenshot({
		path: process.env.CHANGES_SCREENSHOT_DIR
			? path.join(process.env.CHANGES_SCREENSHOT_DIR, name)
			: fallback,
	});
const sent = async (page: Page, cmd: string) =>
	(await invokedCommands(page)).filter((c) => c.cmd === cmd);

for (const mode of ['dark', 'light']) {
	test(`choosing with the keyboard, the page moved aside (${mode})`, async ({ page }, info) => {
		await open(page, null, mode);
		await expect.poll(() => sent(page, 'pkg_webview_create')).toHaveLength(1);
		await page.getByRole('button', { name: 'Sign-in for this page' }).focus();
		await page.keyboard.press('Enter');
		const stay = page.getByRole('radio', { name: /^Stay signed in/ });
		await expect(stay).toBeChecked();
		await expect.poll(() => sent(page, 'pkg_webview_set_rect')).not.toHaveLength(0);
		await shot(page, `sign-in-${mode}.png`, info.outputPath(`sign-in-${mode}.png`));

		await setMockResponse(page, 'pkg_webview_sign_in', { choice: 'out-on-close', canChoose: true });
		await stay.focus();
		await page.keyboard.press('ArrowDown');
		await expect(page.getByRole('radio', { name: 'Sign out when Ikenga closes' })).toBeChecked();
		await expect
			.poll(() => sent(page, 'pkg_webview_sign_in_choose'))
			.toMatchObject([{ args: { pkgId: ID, choice: 'out-on-close' } }]);
	});

	test(`asked before the page is made (${mode})`, async ({ page }, info) => {
		await open(page, { kind: 'ask' }, mode);
		const asked = page.getByRole('region', { name: 'Sign-in for this page' });
		await expect(asked).toContainText('Stay signed in to this page?');
		await shot(page, `sign-in-ask-${mode}.png`, info.outputPath(`sign-in-ask-${mode}.png`));
		await setMockResponse(page, 'pkg_webview_create', MADE);
		await asked.getByRole('button', { name: 'Sign out' }).click();
		await expect(asked).toHaveCount(0);
		expect(await sent(page, 'pkg_webview_sign_in_answer')).toMatchObject([
			{ args: { pkgId: ID, stay: false } },
		]);
	});
}

test('an agent’s click neither answers nor signs out', async ({ page }) => {
	await open(page, { kind: 'ask' });
	const asked = page.getByRole('region', { name: 'Sign-in for this page' });
	await asked
		.getByRole('button', { name: 'Sign out' })
		.evaluate((b) => (b as HTMLButtonElement).click());
	await expect(asked).toBeVisible();
	expect(await sent(page, 'pkg_webview_sign_in_answer')).toEqual([]);
});
