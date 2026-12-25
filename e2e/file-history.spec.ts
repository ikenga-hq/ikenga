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
	setMockResponse,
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
	fs_read: { bytes: [...Buffer.from(NOW)], mime: 'text/plain', print: 'now' },
	fs_kind: 'missing',
	fs_ignored: [null, null, null, null],
	changes_restore_version: { copy: 'e'.repeat(32) },
	changes_copy_version: 'src/splits/round.a41c9e2.ts',
	changes_restore: {},
	db_query: [{ path: FILE, mime: 'text/plain', last_opened: Date.now(), source: null }],
	changes_history: HISTORY,
	changes_version: { after: text(THEN), before: text(BEFORE) },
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
	await open(page, {
		changes_version: { after: { kind: 'binary', size: 2048 }, before: text('') },
	});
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

const asked = async (page: Page, cmd: string) =>
	(await invokedCommands(page)).filter((c) => c.cmd === cmd).map((c) => c.args as any);

test('restores a version, and undoes it', async ({ page }, info) => {
	await open(page);
	await versions(page).getByRole('option').nth(2).click();
	await history(page).getByRole('button', { name: 'Restore this version' }).click();
	await expect(history(page)).toContainText('round.ts is restored');
	// Under the name it had then, and only over what is shown here.
	expect(await asked(page, 'changes_restore_version')).toEqual([
		{
			root: ROOT,
			path: ROUND.path,
			from: ROUND.path,
			which: { kind: 'commit', oid: oid('7d02b1f'), was: 'src/settle.ts' },
			expect: 'now',
		},
	]);
	await shot(page, info, 'history-restored.png');
	await history(page).getByRole('button', { name: 'Undo' }).click();
	await expect(history(page)).toContainText('round.ts is as it was before');
	expect(await asked(page, 'changes_restore')).toEqual([{ root: ROOT, copy: 'e'.repeat(32) }]);
});

test('stays on the version that is picked when a newer one comes in', async ({ page }) => {
	await open(page);
	const saved = { id: 'e'.repeat(32), at: Date.now(), why: 'restored', who: [] };
	await setMockResponse(page, 'changes_history', {
		...HISTORY,
		copies: [saved, ...HISTORY.copies],
	});
	// The first commit is picked by itself, not by a click.
	await history(page).getByRole('button', { name: 'Restore this version' }).click();
	const rows = versions(page).getByRole('option');
	await expect(rows).toHaveCount(6);
	await expect(rows.nth(1)).toContainText('Saved before an earlier version was restored');
	await expect(rows.nth(2)).toHaveAttribute('aria-selected', 'true');
	await expect(rows.nth(2)).toContainText('Round by largest remainder');
});

test('a version is only shown where none can be put back yet', async ({ page }) => {
	await open(page, { changes_history: { ...HISTORY, lookOnly: 'windows' } });
	await expect(
		page.getByText('A version can’t be restored from here on Windows yet.')
	).toBeVisible();
	await expect(page.getByRole('button', { name: 'Restore this version' })).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Copy to a new file' })).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Compare with now' })).toBeVisible();
});

test('says why it wasn’t restored', async ({ page }) => {
	const message = 'src/splits/round.ts changed since. Nothing was written.';
	await open(page, { changes_restore_version: { refused: { code: 'changed', message } } });
	await history(page).getByRole('button', { name: 'Restore this version' }).click();
	await expect(history(page).getByRole('alert')).toContainText(message);
	await expect(history(page).getByRole('button', { name: 'Undo' })).toHaveCount(0);
});

test('copies a version beside the file', async ({ page }) => {
	await open(page);
	await history(page).getByRole('button', { name: 'Copy to a new file' }).click();
	await expect(history(page)).toContainText('This version is in round.a41c9e2.ts');
	expect((await asked(page, 'changes_copy_version'))[0]).toMatchObject({
		path: ROUND.path,
		name: 'round.a41c9e2.ts',
	});
	expect(await asked(page, 'changes_restore_version')).toEqual([]);
});

test('asks first with changes that aren’t saved, and a script can’t restore', async ({ page }) => {
	await open(page);
	const restore = history(page).getByRole('button', { name: 'Restore this version' });
	await expect(restore).toBeEnabled();
	await restore.evaluate((b: HTMLElement) => b.click());
	await history(page).getByRole('button', { name: 'Close' }).click();
	await page.getByRole('button', { name: 'Edit', exact: true }).click();
	await page.locator('.cm-content').first().click();
	await page.keyboard.type('// mine ');
	await page.getByRole('button', { name: 'More pane actions' }).click();
	await page.getByRole('menuitem', { name: 'File history' }).click();
	await restore.click();
	const ask = page.getByRole('dialog', { name: /aren’t saved/ });
	await ask.getByRole('button', { name: 'Cancel' }).click();
	expect(await asked(page, 'changes_restore_version')).toEqual([]);
	await restore.click();
	await ask.getByRole('button', { name: 'Restore this version' }).click();
	await expect(history(page)).toContainText('round.ts is restored');
	await history(page).getByRole('button', { name: 'Close' }).first().click();
	await expect(page.locator('.cm-content').first()).toContainText('// mine');
});
