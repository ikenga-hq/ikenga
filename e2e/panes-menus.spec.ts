// The pane's menus, the list of all tabs, an empty pane and the drop zones,
// against a mocked host.

import path from 'node:path';
import { expect, type Locator, type Page, type TestInfo, test } from '@playwright/test';
import {
	installTauriMock,
	invokedCommands,
	type MockResponses,
	seatResponses,
	seatTerminalResponses,
} from './fixtures/tauri-mock';

const ROOT = '/home/e2e/royalti-co';
const file = (name: string) => ({ path: `${ROOT}/${name}`, mime: 'text/plain' });
const MIN = 60_000;

const HOST: MockResponses = {
	...seatResponses(),
	...seatTerminalResponses(),
	chi_list: [],
	project_artifacts_walk: [],
	git_status: null,
	pty_attach_begin: { data: '', end_offset: 0, token: 1 },
	pty_attach_arm: true,
	terminal_detect_shells: [
		{ id: 'bash', label: 'bash', icon: 'bash', cmd: ['bash', '-l'], kind: 'posix' },
		{ id: 'fish', label: 'fish', icon: 'fish', cmd: ['fish'], kind: 'posix' },
		{ id: 'zsh', label: 'zsh', icon: 'zsh', cmd: ['zsh'], kind: 'posix' },
	],
	fs_read: { bytes: [...Buffer.from('# Status\n')], mime: 'text/markdown' },
	db_query: [
		{ ...file('STATUS.md'), last_opened: Date.now() - 12 * MIN, source: null },
		{ ...file('splits.csv'), last_opened: Date.now() - MIN, source: null },
		{ ...file('../elsewhere/secret.md'), path: '/home/e2e/other/secret.md', last_opened: 1 },
	],
	notifications_list: [
		{
			id: 1,
			kind: 'permission',
			severity: 'warning',
			title: 'wants to run a command',
			body: 'bun run db:migrate',
			action: { kind: 'open.terminal', terminalId: 'e2e-term-3' },
			read_at: null,
			resolved_at: null,
			created_at: Date.now() - 4 * MIN,
			createdAt: Date.now() - 4 * MIN,
		},
	],
};

async function boot(page: Page, mode: 'dark' | 'light' = 'dark', more: MockResponses = {}) {
	await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi']));
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
	}, mode);
	await installTauriMock(page, { responses: { ...HOST, ...more } });
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await expect(page.getByRole('main')).toBeVisible({ timeout: 60_000 });
	await expect(page.locator('[data-seg="unseen"]')).toHaveText('2 running, not open');
}

const focused = (page: Page) => page.locator('[data-pane-id][data-focused="true"]');
const panes = (page: Page) => page.locator('[data-pane-id]');
const menu = (page: Page) => page.getByRole('dialog', { name: 'New tab' });
const calls = async (page: Page, cmd: string) =>
	(await invokedCommands(page)).filter((c) => c.cmd === cmd).map((c) => c.args as any);

async function dots(page: Page) {
	await focused(page).getByRole('button', { name: 'More pane actions' }).click();
	await expect(page.getByRole('menu')).toBeVisible();
}
async function split(page: Page) {
	await dots(page);
	await page.getByRole('menuitem', { name: 'Split right' }).click();
}
/** Open something from the + menu, or from an empty pane's button. */
async function openFromMenu(page: Page, words: string, option: string | RegExp) {
	await focused(page)
		.getByRole('button', { name: /^(New tab|Open something)$/ })
		.click();
	await menu(page).getByRole('combobox').fill(words);
	await menu(page).getByRole('option', { name: option }).click();
	await expect(menu(page)).toHaveCount(0);
}
async function shot(page: Page, info: TestInfo, name: string) {
	const dir = process.env.CHANGES_SCREENSHOT_DIR;
	await page.screenshot({ path: dir ? path.join(dir, name) : info.outputPath(name) });
}

for (const mode of ['dark', 'light'] as const) {
	test(`drawn as the boards (${mode})`, async ({ page }, info) => {
		await boot(page, mode);
		await split(page);
		await expect(page.getByRole('region', { name: 'Nothing open here' })).toBeVisible();
		await focused(page).getByRole('button', { name: 'Open something' }).click();
		await expect(menu(page).getByText('Running, not open here')).toBeVisible();
		await shot(page, info, `menus-new-tab-${mode}.png`);
		await menu(page)
			.getByRole('option', { name: /STATUS\.md/ })
			.click();
		await dots(page);
		await shot(page, info, `menus-pane-${mode}.png`);
	});
}

test('the + menu starts, finds what runs, and lists this project’s recent files only', async ({
	page,
}) => {
	await boot(page);
	await focused(page).getByRole('button', { name: 'New tab' }).click();
	const m = menu(page);
	await expect(m.getByRole('option', { name: /@lead/ })).toContainText('needs you');
	await expect(m.getByRole('option', { name: /STATUS\.md/ })).toBeVisible();
	await expect(m.getByText('secret.md')).toHaveCount(0);
	// The other shells and the pages unfold where they are.
	await expect(m.getByRole('option', { name: /^zsh/ })).toHaveCount(0);
	await m.getByRole('option', { name: /Other shells/ }).click();
	await expect(m.getByRole('option', { name: /^zsh/ })).toBeVisible();
	await m.getByRole('option', { name: /Open a page/ }).click();
	await m.getByRole('option', { name: 'Scratchpads' }).click();
	await expect(focused(page).getByRole('tab')).toHaveCount(2);

	// By keyboard, a Codex session.
	await focused(page).getByRole('button', { name: 'New tab' }).focus();
	await page.keyboard.press('Enter');
	// Once it is up: a key pressed before that goes to the button.
	await expect(m.getByRole('combobox')).toBeFocused();
	await page.keyboard.type('codex ses');
	await page.keyboard.press('Enter');
	await expect.poll(async () => (await calls(page, 'pty_spawn')).length).toBe(1);
	expect(JSON.stringify((await calls(page, 'pty_spawn'))[0])).toContain('codex');
	await focused(page).getByRole('button', { name: 'New tab' }).click();
	await expect(m.getByRole('combobox')).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(menu(page)).toHaveCount(0);
});

/** What lies on top anywhere over `el`, and isn't part of it. */
const coveredBy = (el: Locator) =>
	el.evaluate((node) => {
		const r = node.getBoundingClientRect();
		const over = new Set<string>();
		for (let x = r.left + 6; x < r.right - 6; x += 12) {
			for (let y = r.top + 6; y < r.bottom - 6; y += 12) {
				const top = document.elementFromPoint(x, y);
				if (top && !node.contains(top)) {
					over.add(top.closest('[aria-label]')?.getAttribute('aria-label') ?? top.tagName);
				}
			}
		}
		return [...over];
	});

test('menus lie over the pane beside theirs, and over what floats in it', async ({ page }) => {
	await boot(page);
	await openFromMenu(page, 'terminal', /^New terminal/);
	await split(page);
	const left = panes(page).first();
	const edge = (await left.boundingBox())!;
	const plus = left.getByRole('button', { name: 'New tab' });
	await plus.click();
	await expect(menu(page)).toBeVisible();
	const box = (await menu(page).boundingBox())!;
	expect(box.x + box.width, 'it reaches into the pane beside').toBeGreaterThan(edge.x + edge.width);
	expect(await coveredBy(menu(page))).toEqual([]);
	await expect(plus).not.toHaveAttribute('title');
	await page.keyboard.press('Escape');
	await expect(menu(page)).toHaveCount(0);

	// A terminal's own menu, near the edge.
	await page.mouse.click(edge.x + edge.width - 30, edge.y + edge.height / 2, { button: 'right' });
	const own = page.getByRole('menu', { name: 'Terminal Context Menu' });
	await expect(own).toBeVisible();
	expect(await coveredBy(own)).toEqual([]);
	// Escape closes it, and doesn't reach what runs in the terminal.
	const before = (await calls(page, 'pty_write')).length;
	await page.keyboard.press('Escape');
	await expect(own).toHaveCount(0);
	expect((await calls(page, 'pty_write')).slice(before)).toEqual([]);
});

test('a split opens empty, and what opens takes its place', async ({ page }) => {
	await boot(page);
	await split(page);
	await expect(focused(page).getByRole('tab')).toHaveText(/New tab/);
	await openFromMenu(page, 'STATUS', /STATUS\.md/);
	await expect(page.getByRole('region', { name: 'Nothing open here' })).toHaveCount(0);
	await expect(focused(page).getByLabel('Address')).toHaveValue(/STATUS\.md/);
	// The last tab of the last pane closes too.
	await dots(page);
	await page.getByRole('menuitem', { name: 'Close pane' }).click();
	await focused(page).getByLabel('Address').click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Close' }).click();
	await expect(panes(page)).toHaveCount(1);
	await expect(page.getByRole('region', { name: 'Nothing open here' })).toBeVisible();
});

test('the ⋯ menu: what a file offers, with zoom, width and copy folded in', async ({ page }) => {
	await boot(page);
	await openFromMenu(page, 'STATUS', /STATUS\.md/);
	await dots(page);
	const items = page.getByRole('menu').first().getByRole('menuitem');
	const words = (await items.allInnerTexts()).map((t) => t.split('\n')[0]?.trim());
	expect(words.slice(0, 3)).toEqual(['Split right', 'Split down', 'Maximise this pane']);
	expect(words).toEqual(
		expect.arrayContaining(['Reload', 'Show source', 'File history', 'Zoom', 'Width', 'Copy'])
	);
	expect(words.at(-1)).toBe('Close pane');
	await expect(page.getByRole('menuitem', { name: 'Maximise this pane' })).toBeDisabled();
	// By keyboard into a submenu.
	await page.getByRole('menuitem', { name: /^Zoom/ }).focus();
	await page.keyboard.press('ArrowRight');
	await page.keyboard.press('Enter');
	await dots(page);
	await expect(page.getByRole('menuitem', { name: /^Zoom/ })).toContainText('110%');
	await page.getByRole('menuitem', { name: /^Copy/ }).click();
	await expect(page.getByRole('menuitem', { name: 'Path' })).toBeVisible();
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
	await expect(page.getByRole('menu')).toHaveCount(0);
});

test('a file moves to a window from the menu, and nothing covers its Save', async ({ page }) => {
	await boot(page, 'dark', { window_join_surface: null, window_spawn: 'detached-viewer-1' });
	await openFromMenu(page, 'STATUS', /STATUS\.md/);
	await focused(page).getByRole('button', { name: 'Edit', exact: true }).click();
	const save = focused(page).getByRole('button', { name: 'Save' });
	const covered = await save.evaluate((el) => {
		const r = el.getBoundingClientRect();
		return [r.left + 2, r.right - 2].some(
			(x) => !el.contains(document.elementFromPoint(x, r.top + r.height / 2))
		);
	});
	expect(covered).toBe(false);
	await dots(page);
	await page.getByRole('menuitem', { name: 'Move to a new window' }).click();
	await expect(focused(page).getByText('This file is open in a separate window.')).toBeVisible();
	expect(await calls(page, 'window_spawn')).toHaveLength(1);
	await dots(page);
	await expect(page.getByRole('menuitem', { name: 'Move to a new window' })).toHaveCount(0);
});

test('more tabs than fit, and every tab while one pane fills the window', async ({
	page,
}, info) => {
	await boot(page);
	await split(page);
	for (const [words, option] of [
		['STATUS', /STATUS\.md/],
		['splits', /splits\.csv/],
		['lead', /@lead/],
		['To-dos', 'To-dos'],
		['Scratch', 'Scratchpads'],
	] as const) {
		await openFromMenu(page, words, option);
	}
	await page.setViewportSize({ width: 1180, height: 760 });
	const more = focused(page).getByRole('button', { name: /^\d more$/ });
	await expect(more).toBeVisible();
	await more.click();
	const list = page.getByRole('dialog', { name: 'All tabs' });
	await expect(list).toContainText('In this pane, 5');
	// What waits for you comes first.
	await expect(list.getByRole('option').first()).toContainText('@lead');
	await expect(list.getByRole('option').first()).toContainText('needs you');
	await shot(page, info, 'menus-more-tabs.png');
	await page.keyboard.type('splits');
	await page.keyboard.press('Enter');
	await expect(focused(page).getByRole('tab', { selected: true })).toContainText('splits.csv');

	await page.setViewportSize({ width: 1024, height: 700 });
	await page.keyboard.press('Control+Shift+Enter');
	await focused(page).getByRole('button', { name: 'All 6 tabs' }).click();
	await expect(list).toContainText('In hidden panes, 1');
	await shot(page, info, 'menus-all-tabs.png');
	const before = await focused(page).getAttribute('data-pane-id');
	await list.getByRole('group').nth(1).getByRole('option').first().click();
	expect(await focused(page).getAttribute('data-pane-id')).not.toBe(before);
	await expect(page.locator('[data-pane-id]:not([data-pane-hidden])')).toHaveCount(1);
});

test('dragging a tab: every zone says what it does, and six is the most', async ({
	page,
}, info) => {
	await boot(page);
	await openFromMenu(page, 'To-dos', 'To-dos');
	await split(page);
	const tab = panes(page).first().getByRole('tab').last();
	const zone = (name: string) => page.locator(`[data-zone="${name}"]`);
	const dragTo = async (pane: number, fx: number, fy: number) => {
		const from = (await tab.boundingBox())!;
		const to = (await panes(page).nth(pane).boundingBox())!;
		await page.mouse.move(from.x + 20, from.y + 10);
		await page.mouse.down();
		await page.mouse.move(from.x + 60, from.y + 60, { steps: 4 });
		await page.mouse.move(to.x + to.width * fx, to.y + 40 + (to.height - 40) * fy, { steps: 6 });
	};
	await dragTo(1, 0.9, 0.5);
	await expect(zone('right')).toHaveText('Split right');
	await expect(zone('right')).toHaveAttribute('data-over', 'true');
	await expect(zone('top')).toHaveText('Split up');
	await expect(zone('center')).toHaveText('Open here');
	await shot(page, info, 'menus-drag.png');
	await page.keyboard.press('Escape');
	await page.mouse.up();
	await expect(zone('right')).toHaveCount(0);

	for (let n = await panes(page).count(); n < 6; n++) {
		await dots(page);
		await page.getByRole('menuitem', { name: n % 2 ? 'Split down' : 'Split right' }).click();
	}
	await expect(panes(page)).toHaveCount(6);
	// A lone tab never hides behind a list of itself.
	await expect(panes(page).nth(3).getByRole('button', { name: /more$/ })).toHaveCount(0);
	await dragTo(5, 0.5, 0.95);
	await expect(zone('bottom')).toHaveText('Six panes is the most. Close one to split again.');
	await expect(zone('top')).toHaveText('Can’t split');
	await shot(page, info, 'menus-drag-six.png');
	await page.mouse.up();
	await expect(panes(page)).toHaveCount(6);
	await dragTo(5, 0.5, 0.5);
	await page.mouse.up();
	await expect(panes(page).nth(5)).toContainText('To-dos');
	await expect(panes(page)).toHaveCount(6);
});
