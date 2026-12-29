// The Project sidebar (D: "Files and sessions sidebar").

import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { installRemoteMock } from './fixtures/remote-mock';
import {
	artifactScan,
	installTauriMock,
	MOCK_SEAT_PROJECT,
	type MockResponses,
	seatResponses,
	seatTerminalResponses,
	setMockResponse,
} from './fixtures/tauri-mock';

const ROOT = MOCK_SEAT_PROJECT.root_path;
const file = (name: string, isDir = false) => ({ name, path: `${ROOT}/${name}`, isDir, size: 1 });
const GIT = {
	branch: 'main',
	detached: false,
	ahead: 0,
	behind: 0,
	modified: 4,
	staged: [{ path: 'STATUS.md' }],
	unstaged: [{ path: 'round.ts' }, { path: 'src/a.ts' }],
	untracked: [{ path: 'fix-three-way-split-remainder.test.ts' }],
	conflicted: [],
};

async function open(page: Page, host: MockResponses = {}, mode = 'dark') {
	await page.emulateMedia({ colorScheme: mode as 'dark', reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi']));
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
	}, mode);
	await installTauriMock(page, {
		responses: {
			...seatResponses(),
			...seatTerminalResponses(),
			chi_list: [],
			notifications_list: [],
			git_status: GIT,
			fs_list: {
				__byArg: {
					key: 'dir',
					values: {
						[`${ROOT}/src`]: [{ name: 'a.ts', path: `${ROOT}/src/a.ts`, isDir: false, size: 1 }],
					},
					fallback: [
						file('src', true),
						file('CLAUDE.md'),
						file('fix-three-way-split-remainder.test.ts'),
						file('fix-three-way-split-remainder.ts'),
						file('round.ts'),
						file('STATUS.md'),
					],
				},
			},
			...host,
		},
	});
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	const bar = page.getByRole('navigation', { name: 'Explorer sidebar' });
	await expect(bar.getByTitle(`${ROOT}/round.ts`)).toBeVisible({ timeout: 60_000 });
	return bar;
}
const shot = (page: Page, name: string, fallback: string) =>
	page.screenshot({
		path: process.env.CHANGES_SCREENSHOT_DIR
			? path.join(process.env.CHANGES_SCREENSHOT_DIR, name)
			: fallback,
	});

for (const mode of ['dark', 'light']) {
	test(`headings, words and the section’s own menu (${mode})`, async ({ page }, info) => {
		const bar = await open(page, {}, mode);
		await expect(bar.getByRole('button', { name: 'Files, 4 changed' })).toBeVisible();
		await expect(bar.getByTitle(`${ROOT}/round.ts`)).toContainText('edited');
		await expect(bar.getByTitle(`${ROOT}/STATUS.md`)).toContainText('staged');
		await expect(bar.getByTitle(`${ROOT}/fix-three-way-split-remainder.test.ts`)).toContainText(
			'new'
		);
		await shot(page, `sidebar-${mode}.png`, info.outputPath('a.png'));

		await bar.getByRole('button', { name: 'Options for Files' }).click();
		const menu = page.getByRole('menu');
		await expect(menu).toContainText('Show ignored folders');
		await expect(menu).toContainText('View folder as a grid');
		await shot(page, `sidebar-menu-${mode}.png`, info.outputPath('b.png'));
		await menu.getByRole('menuitem', { name: 'Move section down' }).click();
		await expect(bar.locator('[data-explorer-section]').first()).toHaveAttribute(
			'data-explorer-section',
			'sessions'
		);
	});
}

test('typing in the file search stays there', async ({ page }) => {
	const bar = await open(page);
	const box = bar.getByRole('textbox', { name: 'Find in this project' });
	await box.click();
	await page.keyboard.type('artifact sessions');
	await expect(box).toHaveValue('artifact sessions');
	await expect(box).toBeFocused();
});

test('the arrow keys reach files, folders and headings', async ({ page }) => {
	const bar = await open(page);
	const src = bar.getByTitle(`${ROOT}/src`, { exact: true });
	await src.focus();
	await page.keyboard.press('ArrowRight');
	const inside = bar.getByTitle(`${ROOT}/src/a.ts`);
	await expect(inside).toBeVisible();
	await page.keyboard.press('ArrowDown');
	await expect(inside).toBeFocused();
	// What draws the ring where the browser itself doesn't (WebKit, after a click).
	await expect(inside).toHaveAttribute('data-by-key', '');
	await page.keyboard.press('ArrowLeft');
	await expect(inside).not.toHaveAttribute('data-by-key', '');
	await expect(src).toBeFocused();
	await page.keyboard.press('ArrowLeft');
	await expect(src).toHaveAttribute('aria-expanded', 'false');
	await page.keyboard.press('ArrowLeft');
	await expect(bar.getByRole('button', { name: /^Files,/ })).toBeFocused();
});

test('a long name keeps its ending, and is whole on focus', async ({ page }) => {
	await page.setViewportSize({ width: 1110, height: 800 });
	const bar = await open(page);
	const row = bar.getByTitle(`${ROOT}/fix-three-way-split-remainder.test.ts`);
	const ending = row.getByText('der.test.ts', { exact: true });
	const edge = (await bar.boundingBox())!;
	const box = (await ending.boundingBox())!;
	expect(box.x + box.width).toBeLessThanOrEqual(edge.x + edge.width);
	await bar.getByTitle(`${ROOT}/CLAUDE.md`).focus();
	await page.keyboard.press('ArrowDown');
	await expect(row).toBeFocused();
	await expect(ending).toBeHidden();
	await shot(page, 'sidebar-narrow.png', test.info().outputPath('d.png'));
	const whole = (await row
		.getByText('fix-three-way-split-remainder.test.ts')
		.first()
		.boundingBox())!;
	expect(whole.width).toBeGreaterThan(40);
	const button = (await row.getByRole('button', { name: 'Rename' }).boundingBox())!;
	expect(whole.x + whole.width).toBeLessThanOrEqual(button.x);
});

test('git that can’t be read is said, and the files stay', async ({ page }, info) => {
	const bar = await open(page, { git_status: { __error: 'git status timed out' } });
	const said = bar.getByRole('alert').filter({ hasText: 'Couldn’t read git changes' });
	await expect(said).toBeVisible({ timeout: 30_000 });
	await expect(bar.getByTitle(`${ROOT}/round.ts`)).toBeVisible();
	await shot(page, 'sidebar-git.png', info.outputPath('c.png'));
	await setMockResponse(page, 'git_status', GIT);
	await said.getByRole('button', { name: 'Try again' }).click();
	await expect(said).toHaveCount(0);
	await expect(bar.getByRole('button', { name: 'Files, 4 changed' })).toBeVisible();
});

for (const mode of ['dark', 'light']) {
	test(`finding a file by its name (${mode})`, async ({ page }, info) => {
		const bar = await open(
			page,
			{
				fs_search: {
					matches: [
						`${ROOT}/src`,
						`${ROOT}/src/splits/round.ts`,
						`${ROOT}/src/splits/fix-three-way-split-remainder.test.ts`,
						`${ROOT}/round.ts`,
					],
					folders: [`${ROOT}/src`],
					truncated: false,
				},
			},
			mode
		);
		const box = bar.getByRole('textbox', { name: 'Find in this project' });
		await box.fill('r');
		const found = bar.getByRole('region', { name: 'Found in this project' });
		await expect(found).toContainText('4 names match.');
		await expect(bar.getByRole('button', { name: /^Files,/ })).toBeHidden();
		await shot(page, `sidebar-find-${mode}.png`, info.outputPath('e.png'));

		// From the box into the list, and to a file.
		await page.keyboard.press('ArrowDown');
		await expect(found.locator('[data-list-row]').first()).toBeFocused();
		await found.getByTitle(`${ROOT}/src/splits/round.ts`).press('Enter');
		await expect(page.getByRole('tab', { name: /round\.ts/ })).toBeVisible();

		await box.press('Escape');
		await expect(found).toHaveCount(0);
		await expect(bar.getByRole('button', { name: /^Files,/ })).toBeVisible();
		await expect(box).toBeFocused();
	});
}

test('"Find in this folder" from a folder’s menu', async ({ page }) => {
	const bar = await open(page, { fs_search: { matches: [], folders: [], truncated: false } });
	await bar.getByTitle(`${ROOT}/src`, { exact: true }).click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Find in this folder' }).click();
	const box = bar.getByRole('textbox', { name: 'Find in this folder' });
	await expect(box).toBeFocused();
	await expect(bar.getByText('Only in src')).toBeVisible();
	await page.keyboard.type('zzz');
	await expect(bar.getByText('No file or folder is called “zzz”.')).toBeVisible();
	await bar.getByRole('button', { name: 'Whole project' }).click();
	await expect(bar.getByRole('textbox', { name: 'Find in this project' })).toBeFocused();
});

for (const mode of ['dark', 'light']) {
	test(`finding text inside files (${mode})`, async ({ page }, info) => {
		const line = (n: number, before: string, hit: string, after = '') => ({
			n,
			before,
			hit,
			after,
		});
		const bar = await open(
			page,
			{
				fs_search: { matches: [], folders: [], truncated: false },
				fs_read: { bytes: [...Buffer.from('a\n'.repeat(40))], mime: 'text/plain', print: 'x' },
				fs_search_text: {
					files: [
						{
							path: `${ROOT}/src/splits/round.ts`,
							lines: [
								line(8, 'for (const i of by', 'Remainder', '(raw)) {'),
								line(17, 'export function by', 'Remainder', '(raw: number[])'),
							],
							more: false,
						},
						{
							path: `${ROOT}/src/db/0042_split_remainder.sql`,
							lines: [line(2, 'alter table splits add ', 'remainder', ' int;')],
							more: true,
						},
					],
					stopped: 'time',
					skipped: { big: 1, binary: 3, unread: 0 },
					unopened: [],
				},
			},
			mode
		);
		await bar.getByRole('textbox', { name: 'Find in this project' }).fill('remainder');
		await expect(bar.getByText('It appears inside at least 2 files.')).toBeVisible();
		await bar.getByRole('button', { name: 'Look inside files' }).click();
		await expect(
			bar.getByText(/^At least 3 lines in 2 files\. Stopped after 5 seconds/)
		).toBeVisible();
		await expect(bar.getByRole('textbox')).toBeFocused();
		await shot(page, `sidebar-inside-${mode}.png`, info.outputPath('g.png'));

		// Down to the file, right into its lines, and to one of them.
		await page.keyboard.press('ArrowDown');
		await expect(bar.getByRole('button', { name: /^round\.ts/ })).toBeFocused();
		await page.keyboard.press('ArrowDown');
		await page.keyboard.press('Enter');
		await expect(page.getByRole('tab', { name: /round\.ts/ })).toBeVisible();
	});
}

const agent = (id: string, title: string, over: object = {}) => ({
	id,
	title,
	spec: { cwd: ROOT, cmd: ['claude'], wrap: { engine: 'claude' } },
	ptyId: null,
	mode: 'ephemeral',
	status: 'exited',
	wasRunning: false,
	exitCode: 0,
	createdAt: 1_760_000_000_000,
	endedAt: 1_760_000_000_000 + Number(id.replace(/\D/g, '')),
	owner: { kind: 'sidepane' },
	...over,
});
const talk = (id: string, title: string, state: string, over: object = {}) => ({
	id,
	engine_id: 'claude-code',
	title,
	cwd: ROOT,
	project_id: MOCK_SEAT_PROJECT.id,
	model: null,
	mode: 'default',
	state,
	error: null,
	started_at: '2026-01-01T10:00:00Z',
	last_seen_at: '2026-01-01T10:00:00Z',
	archived_at: null,
	...over,
});

for (const mode of ['dark', 'light']) {
	test(`the sessions, what matters first (${mode})`, async ({ page }, info) => {
		const tabs = [
			...[1, 2, 3, 4, 5].map((n) => agent(`old-${n}`, `earlier ${n}`)),
			agent('live-1', 'claude', { wasRunning: true, status: 'running' }),
			agent('away-1', 'claude', { wasRunning: true, status: 'running' }),
			agent('away-2', 'codex', { wasRunning: true, status: 'running' }),
		];
		const bar = await open(
			page,
			{
				seats_list: [],
				'plugin:sql|select': {
					__byArg: {
						key: 'values',
						values: { '["terminal.tabs"]': [{ value: JSON.stringify(tabs) }] },
						fallback: [],
					},
				},
				pty_terminal_list: [
					{
						terminal_id: 'live-1',
						pty_id: 'pty-1',
						cwd: ROOT,
						cmd: ['claude'],
						engine_id: 'claude',
						status: 'running',
					},
				],
				settings_read_file: {
					effective: { workspace: { conversations: true }, engines: { resumeTerminals: false } },
				},
				session_list: [
					talk('c1', 'Tidy the exporter', 'running'),
					talk('c2', 'Fix login redirect', 'needs_you'),
					talk('c3', 'Rename the seats table', 'idle', { mode: 'bypassPermissions' }),
					talk('c4', 'Nightly import', 'failed', { engine_id: 'codex' }),
				],
			},
			mode
		);
		const sessions = bar.locator('[data-explorer-section="sessions"]');
		await expect(sessions.getByText('2 sessions didn’t come back')).toBeVisible();
		const rows = sessions.locator('[data-list-row]');
		await expect(rows).toHaveCount(10);
		for (const [i, words] of [
			/Fix login redirect.*needs you/,
			/Nightly import.*failed/,
			/Tidy the exporter.*working/,
			/claude.*Runs everything without asking/,
			/Rename the seats table.*Skip all.*ready/,
		].entries()) {
			await expect(rows.nth(i)).toHaveText(words);
		}
		await expect(rows.nth(8)).toHaveText('4 earlier');
		await expect(rows.last()).toHaveText('Past sessions');
		await sessions.scrollIntoViewIfNeeded();
		await shot(page, `sidebar-sessions-${mode}.png`, info.outputPath('h.png'));
	});
}

test('a row stays under the pointer while the list changes', async ({ page }) => {
	const list = (last: string) => [
		talk('c1', 'Alpha', 'idle'),
		talk('c2', 'Beta', 'idle'),
		talk('c3', 'Gamma', last),
	];
	const bar = await open(page, {
		seats_list: [],
		// What stands above it must not grow meanwhile, and push it from the pointer.
		project_artifacts_scan: artifactScan([]),
		settings_read_file: { effective: { workspace: { conversations: true } } },
		session_list: list('idle'),
	});
	// Not by role: an open menu hides the rest of the page from those.
	const rows = page.locator('[data-explorer-section="sessions"] [data-list-row]');
	const alpha = rows.filter({ hasText: 'Alpha' });
	await expect(bar.getByText('Nothing built yet')).toBeVisible();
	await alpha.hover();
	const place = await alpha.evaluate((el) => [...(el.parentElement?.children ?? [])].indexOf(el));
	await setMockResponse(page, 'session_list', list('needs_you'));
	await expect(rows.filter({ hasText: 'Gamma' })).toContainText('needs you', { timeout: 15_000 });
	expect(await alpha.evaluate((el) => [...(el.parentElement?.children ?? [])].indexOf(el))).toBe(
		place
	);
	await page.getByRole('main').hover();
	await expect(rows.filter({ hasText: /Alpha|Gamma/ }).first()).toContainText('Gamma');

	// The same while a row's menu is open, wherever the pointer went.
	await alpha.click({ button: 'right' });
	await expect(page.getByRole('menu')).toBeVisible();
	const box = page.viewportSize() ?? { width: 1000, height: 700 };
	await page.mouse.move(box.width - 200, box.height / 2);
	await setMockResponse(page, 'session_list', list('idle'));
	await expect(rows.filter({ hasText: 'Gamma' })).toContainText('ready', { timeout: 15_000 });
	// Longer than the second it waits once everyone has left.
	await page.waitForTimeout(1_500);
	await expect(rows.first()).toContainText('Gamma');
	// The menu gives the focus back to its row, and then the keyboard is there.
	await page.keyboard.press('Escape');
	await page.getByRole('main').click({ position: { x: 5, y: 300 } });
	await expect(rows.first()).toContainText('Alpha');

	// A menu that closes under the pointer takes away what the pointer was on.
	await alpha.click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Open', exact: true }).click();
	await expect(page.getByRole('menu')).toHaveCount(0);
	await page.getByRole('main').click({ position: { x: 5, y: 300 } });
	await setMockResponse(page, 'session_list', list('needs_you'));
	await expect(rows.first()).toContainText('Gamma', { timeout: 15_000 });
});

for (const width of [1280, 1110]) {
	test(`the top of the sidebar: the search box and two buttons (${width})`, async ({
		page,
	}, info) => {
		await page.setViewportSize({ width, height: 900 });
		const bar = await open(page, { seats_list: [] });
		await expect(bar.getByRole('button', { name: /^Project:/ })).toHaveCount(0);
		const box = await bar.getByRole('textbox', { name: 'Find in this project' }).boundingBox();
		for (const name of ['Sections', 'Collapse all sections']) {
			const button = await bar.getByRole('button', { name, exact: true }).boundingBox();
			const at = (b: typeof box) => (b ? b.y + b.height / 2 : 0);
			expect(Math.abs(at(button) - at(box))).toBeLessThan(2);
			expect(button?.x ?? 0).toBeGreaterThan((box?.x ?? 0) + (box?.width ?? 0) - 1);
		}
		await expect(bar.getByRole('button', { name: /^Equipment/ })).toBeVisible();
		// What the one in the sidebar did is all in the title row.
		await page.getByTestId('title-project-chip').click();
		await expect(page.getByRole('button', { name: 'New project…' })).toBeVisible();
		await expect(page.getByRole('button', { name: 'Manage projects…' })).toBeVisible();
		await page.keyboard.press('Escape');
		await shot(page, `sidebar-top-${width}.png`, info.outputPath('h.png'));
	});
}

for (const mode of ['dark', 'light']) {
	test(`the server out of reach, and a large folder (${mode})`, async ({ page }, info) => {
		await page.emulateMedia({ colorScheme: mode as 'dark', reducedMotion: 'reduce' });
		await page.addInitScript((m) => {
			localStorage.setItem(
				'ikenga.theme',
				JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
			);
		}, mode);
		const entry = (path: string, isDir = false) => ({
			path: `${ROOT}/${path}`,
			name: path.split('/').pop(),
			isDir,
			size: 1,
			modifiedMs: 0,
		});
		const many = Array.from({ length: 1_200 }, (_, i) =>
			entry(`logs/${String(i).padStart(4, '0')}.log`)
		);
		await installRemoteMock(page, {
			tier: 't0',
			responses: {
				...seatResponses(),
				fs_list: {
					__byArg: {
						key: 'dir',
						values: {
							[ROOT]: [
								entry('logs', true),
								entry('src', true),
								entry('a.ts'),
								{ ...entry('old-notes'), broken: true },
							],
							[`${ROOT}/logs`]: many,
							[`${ROOT}/src`]: [entry('src/b.ts')],
						},
						fallback: [],
					},
				},
			},
		});
		await page.goto('/?token=x', { waitUntil: 'domcontentloaded' });
		const bar = page.getByRole('navigation', { name: 'Explorer sidebar' });
		const logs = bar.getByTitle(`${ROOT}/logs`, { exact: true });
		await logs.click({ timeout: 60_000 });
		const more = bar.getByRole('button', { name: /^Show 500 more/ });
		await expect(more).toContainText('500 of 1,200');
		await more.focus();
		await shot(page, `sidebar-large-${mode}.png`, info.outputPath('large.png'));
		await page.keyboard.press('Enter');
		await expect(bar.getByTitle(`${ROOT}/logs/0500.log`)).toBeFocused();
		await logs.click();

		await page.context().setOffline(true);
		await expect(
			bar.getByText('The server is out of reach. You can read what’s already open here.')
		).toBeVisible();
		await expect(bar.getByRole('button', { name: /^Files, as of \d/ })).toBeVisible();
		await expect(bar.getByRole('textbox', { name: 'Find in this project' })).toBeDisabled();
		await bar.getByTitle(`${ROOT}/src`, { exact: true }).click();
		await expect(bar.getByText('Can’t be read until the server is back.')).toBeVisible();
		await shot(page, `sidebar-offline-${mode}.png`, info.outputPath('offline.png'));

		await page.context().setOffline(false);
		await expect(bar.getByTitle(`${ROOT}/src/b.ts`)).toBeVisible();
		await expect(bar.getByText(/out of reach/)).toHaveCount(0);
	});
}
