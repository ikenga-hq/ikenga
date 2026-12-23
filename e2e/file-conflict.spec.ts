// Two people, or a person and an agent, change one file. The writes themselves
// are tested against a host that compares (`keep-both.test.tsx`).

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import { ROUND } from './fixtures/changes';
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
const FILE = `${ROOT}/${ROUND.path}`;
const BASE = `export function settle(total: Cents) {
  const raw = splits.map((s) => total * s.share);
  let left = total - sum(raw);
  return raw;
}
`;
const THEIRS = BASE.replace('return raw;', 'return out;');
const read = (text: string) => ({
	bytes: [...Buffer.from(text)],
	mime: 'text/plain',
	print: `p${text.length}`,
});
const HOST: MockResponses = {
	...seatResponses(),
	...seatTerminalResponses(),
	chi_list: [],
	project_artifacts_walk: [],
	notifications_list: [],
	git_status: null,
	fs_read: read(BASE),
	fs_kind: 'missing',
	fs_ignored: [null, null, null, null],
	fs_write: { outcome: 'saved', print: 'x' },
	fs_trash: null,
	db_query: [{ path: FILE, mime: 'text/plain', last_opened: Date.now(), source: null }],
	changes_last_by: { who: { id: 'gone-long-ago', seat: 'review' }, at: Date.now() - 60_000 },
};

async function conflict(page: Page, mode: 'dark' | 'light' = 'dark', host: MockResponses = {}) {
	await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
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
	await page.getByRole('button', { name: 'New tab' }).click();
	const menu = page.getByRole('dialog', { name: 'New tab' });
	await menu.getByRole('combobox').fill('round');
	await menu.getByRole('option', { name: /round\.ts/ }).click();
	await page.getByRole('button', { name: 'Edit', exact: true }).click();
	await page.locator('.cm-content').first().click();
	await page.keyboard.type('// mine ');
	await setMockResponse(page, 'fs_read', read(THEIRS));
	await page.getByRole('button', { name: 'Save', exact: true }).click();
}
async function shot(page: Page, info: TestInfo, name: string) {
	const dir = process.env.CHANGES_SCREENSHOT_DIR;
	await page.screenshot({ path: dir ? path.join(dir, name) : info.outputPath(name) });
}
const writes = async (page: Page) =>
	(await invokedCommands(page)).filter((c) => c.cmd === 'fs_write').map((c) => c.args as any);

for (const mode of ['dark', 'light'] as const) {
	test(`drawn as the board (${mode})`, async ({ page }, info) => {
		await conflict(page, mode);
		const alert = page.getByRole('alert').filter({ hasText: 'saved this file while' });
		await expect(alert).toContainText('@review saved this file while you were editing');
		await expect(page.getByRole('region', { name: 'Difference 1 of 1' })).toBeVisible();
		await expect(alert.getByRole('button', { name: /round\.mine\.ts/ })).toBeEnabled();
		await shot(page, info, `conflict-${mode}.png`);
	});
}

test('keeps mine beside the file, and says where', async ({ page }, info) => {
	await conflict(page);
	await page.getByRole('button', { name: 'Use @review’s, keep mine as round.mine.ts' }).click();
	await expect(page.getByText('Your version is in round.mine.ts')).toBeVisible();
	await expect(page.locator('.cm-content').first()).toContainText('return out;');
	await expect(page.locator('.cm-content').first()).not.toContainText('// mine');
	const [only, ...more] = await writes(page);
	expect(more).toEqual([]);
	expect(only).toMatchObject({ path: FILE.replace('.ts', '.mine.ts'), expect: '-' });
	expect(Buffer.from(only.bytes).toString()).toContain('// mine');
	await shot(page, info, 'conflict-kept.png');
	await page.getByRole('button', { name: 'Move it to the trash' }).click();
	await expect(page.getByText('Your version is in round.mine.ts')).toHaveCount(0);
});

test('a page’s own script can’t choose', async ({ page }) => {
	await conflict(page);
	const use = page.getByRole('button', { name: /^Use mine/ });
	await expect(use).toBeEnabled();
	await use.evaluate((b: HTMLElement) => b.click());
	await page.waitForTimeout(300);
	expect(await writes(page)).toEqual([]);
});
