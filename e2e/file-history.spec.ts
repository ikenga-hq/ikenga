// A file's history against a mocked host. What git answers is tested in Rust, on
// real repositories (`src-tauri/src/server/shared/changes/tests.rs`).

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
} from './fixtures/tauri-mock';

const ROOT = MOCK_SEAT_PROJECT.root_path;
const FILE = `${ROOT}/${ROUND.path}`;
const oid = (s: string) => s.padEnd(40, '0');
const DAY = 86_400_000;
const NOW = `export function settle(total: Cents) {
  const raw = splits.map((s) => total * s.share);
  const out = raw.map((n) => Math.floor(n));
  let left = total - sum(out);
  return check(out, total);
}
`;
const THEN = NOW.replace('  return check(out, total);', '  return out;');
const BEFORE = `export function settle(total: Cents) {
  const raw = splits.map((s) => total * s.share);
  return raw.map((n) => Math.round(n));
}
`;
const commit = (id: string, subject: string, author: string, ago: number, more: object = {}) => ({
	oid: oid(id),
	path: ROUND.path,
	was: null,
	author,
	at: Date.now() - ago,
	subject,
	kind: 'edited',
	...more,
});
const HISTORY = {
	repo: 'yes',
	more: false,
	uncommitted: true,
	copies: [{ id: 'f'.repeat(32), at: Date.now() - 5 * DAY, why: 'revert', who: [] }],
	versions: [
		commit('a41c9e2', 'Round by largest remainder', 'Lead', 3 * 3_600_000),
		commit('7d02b1f', 'Move settle out of the route', 'Scout', DAY, {
			kind: 'renamed',
			was: 'src/settle.ts',
		}),
		commit('19be004', 'First splits module', 'Ned', 19 * DAY, { kind: 'new' }),
	],
};
const text = (t: string) => ({ kind: 'text', text: t });
const HOST: MockResponses = {
	...seatResponses(),
	...seatTerminalResponses(),
	chi_list: [],
	project_artifacts_walk: [],
	notifications_list: [],
	git_status: null,
	fs_read: { bytes: [...Buffer.from(NOW)], mime: 'text/plain' },
	db_query: [{ path: FILE, mime: 'text/plain', last_opened: Date.now(), source: null }],
	changes_history: HISTORY,
	changes_version: { then: text(THEN), before: text(BEFORE) },
	changes_last_by: { who: { id: 'e2e-term-3', seat: 'review' }, at: Date.now() - 600_000 },
};

async function open(page: Page, host: MockResponses = {}, mode: 'dark' | 'light' = 'dark') {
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
	await page.getByRole('button', { name: 'More pane actions' }).click();
	await page.getByRole('menuitem', { name: 'File history' }).click();
}
const history = (page: Page) => page.getByRole('region', { name: 'History of round.ts' });
const versions = (page: Page) => page.getByRole('listbox', { name: 'Versions' });
async function shot(page: Page, info: TestInfo, name: string) {
	const dir = process.env.CHANGES_SCREENSHOT_DIR;
	await page.screenshot({ path: dir ? path.join(dir, name) : info.outputPath(name) });
}

for (const mode of ['dark', 'light'] as const) {
	test(`drawn as the board (${mode})`, async ({ page }, info) => {
		await open(page, {}, mode);
		await expect(history(page)).toContainText('4 versions of round.ts');
		await expect(versions(page).getByRole('option').first()).toContainText(
			/Saved by @\w+, not in Git yet/
		);
		await expect(history(page).getByRole('region', { name: 'Change 1 of 1' })).toContainText(
			'Math.floor'
		);
		await shot(page, info, `history-${mode}.png`);
	});
}

test('each version: what it changed, and how it compares with now', async ({ page }) => {
	await open(page);
	const rows = versions(page).getByRole('option');
	await expect(rows).toHaveCount(5);
	await expect(rows.nth(1)).toHaveAttribute('aria-selected', 'true');
	await expect(history(page)).toContainText('What this version changed, +3 −1');
	await history(page).getByRole('button', { name: 'Compare with now' }).click();
	await expect(history(page)).toContainText('What changed since, up to what is on disk now, +1 −1');
	await expect(history(page).getByText('return check(out, total);')).toBeVisible();

	// By keyboard, down to the renamed one: asked for by the name it had.
	await rows.nth(1).focus();
	await page.keyboard.press('ArrowDown');
	await expect(rows.nth(2)).toBeFocused();
	await expect(rows.nth(2)).toContainText('was src/settle.ts');
	const asked = async () =>
		(await invokedCommands(page))
			.filter((c) => c.cmd === 'changes_version')
			.map((c) => c.args as any);
	await expect
		.poll(async () => (await asked()).at(-1)?.which)
		.toEqual({ kind: 'commit', oid: oid('7d02b1f'), was: 'src/settle.ts' });

	// A saved copy has only now to be compared with.
	await rows.filter({ hasText: 'Saved copy' }).click();
	await expect(history(page)).toContainText('up to what is on disk now');
	await expect(history(page).getByRole('button', { name: 'Compare with now' })).toHaveCount(0);

	await history(page).getByRole('button', { name: 'Everyone' }).click();
	await page.getByRole('menuitemradio', { name: 'Scout' }).click();
	await expect(rows).toHaveCount(1);
	await history(page).getByRole('button', { name: 'Close' }).click();
	await expect(history(page)).toHaveCount(0);
});

test('says why there is nothing to see', async ({ page }, info) => {
	const none = { repo: 'none', versions: [], copies: [], more: false, uncommitted: false };
	await open(page, { changes_history: none });
	await expect(history(page)).toContainText('isn’t tracked with Git');
	await shot(page, info, 'history-none.png');
});
test('a version that isn’t text', async ({ page }) => {
	await open(page, { changes_version: { then: { kind: 'binary', size: 2048 }, before: text('') } });
	await expect(history(page)).toContainText('This version isn’t text (2 KB)');
});

test('changes that aren’t saved: what the edit began with', async ({ page }) => {
	await open(page);
	await history(page).getByRole('button', { name: 'Close' }).click();
	await page.getByRole('button', { name: 'Edit', exact: true }).click();
	await page.locator('.cm-content').first().click();
	await page.keyboard.type('// mine ');
	await page.getByRole('button', { name: 'More pane actions' }).click();
	await page.getByRole('menuitem', { name: 'File history' }).click();
	const row = versions(page).getByRole('option', { name: /Before you started this edit/ });
	await row.click();
	await expect(history(page)).toContainText('What you have changed and not saved, +1');
	await history(page).getByRole('button', { name: 'Close' }).click();
	await expect(page.locator('.cm-content').first()).toContainText('// mine');
});
