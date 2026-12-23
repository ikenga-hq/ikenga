// An address with nothing at it (D: "Typing an address that isn't there").

import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import {
	installTauriMock,
	invokedCommands,
	MOCK_SEAT_PROJECT,
	type MockResponses,
	seatResponses,
	seatTerminalResponses,
	setMockResponse,
} from './fixtures/tauri-mock';

const ROOT = MOCK_SEAT_PROJECT.root_path;
const at = (p: string) => `${ROOT}/${p}`;
const HOST: MockResponses = {
	...seatResponses(),
	...seatTerminalResponses(),
	chi_list: [],
	project_artifacts_walk: [],
	notifications_list: [],
	git_status: null,
	fs_stat: { __error: 'stat failed: No such file or directory (os error 2)' },
	fs_read: { bytes: [...Buffer.from('export const a = 1;\n')], mime: 'text/plain', print: 'x' },
	fs_search: {
		matches: [at('src/splits/round.ts'), at('src/splits/round.test.ts'), at('src/tax.ts')],
		truncated: false,
	},
};

async function go(page: Page, address: string, host: MockResponses = {}, mode = 'dark') {
	await page.emulateMedia({ colorScheme: mode as 'dark', reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi']));
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
	}, mode);
	await installTauriMock(page, { responses: { ...HOST, ...host } });
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await expect(page.getByRole('main')).toBeVisible({ timeout: 60_000 });
	const bar = page.getByRole('textbox', { name: 'Address' });
	await bar.fill(address);
	await bar.press('Enter');
	return bar;
}
const said = (page: Page) => page.getByRole('region', { name: 'Page not found' });

for (const mode of ['dark', 'light']) {
	test(`a file that isn’t there, and the one that was meant (${mode})`, async ({ page }, info) => {
		const bar = await go(page, 'src/splits/ruond.ts', {}, mode);
		await expect(said(page)).toContainText('No file at this address.');
		await expect(said(page).getByRole('listitem')).toHaveText([
			'src/splits/round.ts',
			'src/splits/round.test.ts',
		]);
		await expect(bar).toHaveAttribute('aria-invalid', 'true');
		const dir = process.env.CHANGES_SCREENSHOT_DIR;
		const name = `not-found-${mode}.png`;
		await page.screenshot({ path: dir ? path.join(dir, name) : info.outputPath(name) });

		await setMockResponse(page, 'fs_stat', { size: 1, isDir: false, modifiedMs: 0, mime: '' });
		await said(page).getByRole('button', { name: 'src/splits/round.ts', exact: true }).click();
		await expect(bar).toHaveValue(at('src/splits/round.ts'));
		await expect(bar).not.toHaveAttribute('aria-invalid', 'true');
		await expect(page.getByRole('main')).toContainText('export const a');
	});
}

test('a file that comes after all is shown', async ({ page }) => {
	await go(page, at('src/soon.ts'));
	await expect(said(page)).toContainText('Nothing with a name like it was found.');
	await setMockResponse(page, 'fs_stat', { size: 1, isDir: false, modifiedMs: 0, mime: '' });
	await expect(page.getByRole('main')).toContainText('export const a', { timeout: 10_000 });
});

test('one that may not be looked at isn’t called missing', async ({ page }) => {
	await go(page, '/home/other/x.ts', { fs_stat: { __error: 'path outside allowlist: /home/x' } });
	await expect(page.getByRole('main')).toContainText('isn’t allowed to open this folder yet');
	await expect(said(page)).toHaveCount(0);
	expect((await invokedCommands(page)).filter((c) => c.cmd === 'fs_search')).toEqual([]);
});

test('a page of Ikenga that isn’t there', async ({ page }) => {
	await go(page, '/setings');
	await expect(said(page)).toContainText('No page at this address.');
	await said(page)
		.getByRole('button', { name: /^Settings/ })
		.click();
	await expect(page.getByRole('main')).toContainText('Profile');
});
