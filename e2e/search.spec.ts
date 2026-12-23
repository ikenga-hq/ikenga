// Search (⌘K), end to end against the mocked host: every group in one list,
// files arriving late, the three ways to open, and narrow windows.

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import {
	artifactScan,
	installTauriMock,
	invokedCommands,
	MOCK_SEAT_PROJECT,
	type MockResponses,
	seatResponses,
	seatTerminalResponses,
} from './fixtures/tauri-mock';

const NOW = Date.now();
const ROOT = MOCK_SEAT_PROJECT.root_path;
const FILES = [
	`${ROOT}/src/splits/round.ts`,
	`${ROOT}/src/splits/split.test.ts`,
	`${ROOT}/docs/split-rules.md`,
	`${ROOT}/src/splits`,
];

/** The seats' terminals, with the codex one named after its work. */
function terminals(): MockResponses {
	const raw = JSON.stringify(seatTerminalResponses());
	return JSON.parse(
		raw.replaceAll(String.raw`title\":\"codex`, String.raw`title\":\"split rounding`)
	);
}

const HOST: MockResponses = {
	chi_list: [],
	...seatResponses(),
	...terminals(),
	notifications_list: {
		__byArg: {
			key: 'needsYou',
			values: {
				true: [
					{
						id: 1,
						kind: 'permission',
						title: 'claude wants to run a command',
						body: 'bun run db:migrate',
						source: 'iyke.hooks',
						dedupeKey: null,
						count: 1,
						createdAt: NOW - 70_000,
						updatedAt: NOW - 70_000,
						readAt: null,
						resolvedAt: null,
						projectId: MOCK_SEAT_PROJECT.id,
						action: {
							kind: 'permission.decide',
							requestId: 'r-1',
							terminalId: 'e2e-term-3',
							ask: {
								tool: 'Bash',
								text: 'bun run db:migrate',
								clipped: false,
								says: null,
								cwd: ROOT,
							},
						},
					},
				],
			},
			fallback: [],
		},
	},
	project_artifacts_scan: artifactScan(['q3-splits-review', 'royalti-pulse'].map((name) => ({
		path: `${ROOT}/artifacts/${name}.html`,
		name,
		kind: 'report',
		version: null,
		starred: false,
		has_manifest: true,
		modified_at: NOW - 70 * 60_000,
		size_bytes: 1000,
	}))),
	fs_search: {
		__byArg: {
			key: 'query',
			values: {
				split: { matches: FILES.slice(1), truncated: false },
				rules: { matches: [FILES[2]], truncated: false },
			},
			fallback: { matches: [], truncated: false },
		},
	},
	fs_kind: {
		__byArg: { key: 'path', values: { [`${ROOT}/src/splits`]: 'dir' }, fallback: 'file' },
	},
	db_query: {
		__byArg: {
			key: 'params',
			values: {
				'[200]': [`${ROOT}/src/splits/round.ts`, `${ROOT}/README.md`].map((p) => ({
					path: p,
					mime: 'text/plain',
					last_opened: NOW,
					source: 'tree',
				})),
			},
			fallback: [],
		},
	},
};

function shotPath(testInfo: TestInfo, name: string): string {
	const dir = process.env.SEARCH_SCREENSHOT_DIR;
	return dir ? path.join(dir, name) : testInfo.outputPath(name);
}

async function boot(page: Page, mode: 'dark' | 'light' = 'dark') {
	await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
		localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi', 'obi']));
	}, mode);
	await installTauriMock(page, { responses: HOST });
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await expect(page.getByTestId('title-search')).toBeVisible({ timeout: 60_000 });
	await expect(page.getByTestId('needs-you-button')).toHaveText('1 needs you');
}

/** Holds every file search until the returned function is called. */
async function holdFiles(page: Page): Promise<(fail?: string) => Promise<void>> {
	await page.evaluate(() => {
		const w = window as never as {
			__TAURI_INTERNALS__: { invoke: (c: string, a?: unknown) => Promise<unknown> };
			__release: (fail?: string) => void;
		};
		const real = w.__TAURI_INTERNALS__.invoke;
		const gate = new Promise<void>((ok, no) => {
			w.__release = (fail) => (fail ? no(new Error(fail)) : ok());
		});
		gate.catch(() => {});
		w.__TAURI_INTERNALS__.invoke = async (c, a) => {
			if (c === 'fs_search') await gate;
			return real(c, a);
		};
	});
	return (fail) =>
		page.evaluate(
			(f) => (window as never as { __release: (x?: string) => void }).__release(f),
			fail
		);
}

const search = (page: Page) => page.getByRole('dialog', { name: 'Command palette' });
const row = (page: Page, name: string | RegExp) => search(page).getByRole('option', { name });
const group = (page: Page, id: string) => search(page).locator(`[data-search-group="${id}"]`);
const selected = (page: Page) => search(page).locator('[role="option"][aria-selected="true"]');

test('the title-row box opens it; nothing typed shows recent sessions and files', async ({
	page,
}) => {
	await boot(page);
	await page.getByTestId('title-search').click();
	await expect(group(page, 'sessions')).toContainText('Recent sessions');
	await expect(row(page, /^@lead/)).toContainText('wants to run a command');
	// A seat with a run and no terminal reads as it does in the sidebar.
	await expect(row(page, /^@nightly/)).toContainText('working');
	await expect(group(page, 'files')).toContainText('README.md');
	await expect(group(page, 'actions')).toHaveCount(0);
	await page.keyboard.press('Escape');
	await expect(search(page)).toHaveCount(0);
	await expect(page.getByTestId('title-search')).toBeFocused();
});

test('late files leave the highlighted row where it is', async ({ page }) => {
	await boot(page);
	const release = await holdFiles(page);
	await page.getByTestId('title-search').click();
	await page.keyboard.type('split');
	await expect(group(page, 'sessions')).toContainText('@review · split rounding');
	await expect(group(page, 'artifacts')).toContainText('q3-splits-review');
	await expect(group(page, 'actions')).toContainText('Split right');
	await expect(search(page).locator('[data-search-status]')).toHaveText('Searching files…');
	await page.keyboard.press('ArrowDown');
	const name = await selected(page).getAttribute('aria-label');
	const before = await selected(page).boundingBox();
	await release();
	await expect(group(page, 'files')).toContainText('split-rules.md');
	await expect(selected(page)).toHaveAttribute('aria-label', name!);
	expect((await selected(page).boundingBox())!.y).toBe(before!.y);
	await expect(page.getByTestId('search-count')).toContainText(/\d+ results: .*3 files/);
	const active = await search(page).getByRole('combobox').getAttribute('aria-activedescendant');
	expect(active).toBe(await selected(page).getAttribute('id'));
});

test('a failed file search leaves the rest working', async ({ page }) => {
	await boot(page);
	const release = await holdFiles(page);
	await page.getByTestId('title-search').click();
	await page.keyboard.type('q3');
	await release('outside allowed folders');
	await expect(search(page).getByRole('alert')).toContainText("Couldn't search files");
	await page.keyboard.press('Enter');
	await expect(search(page)).toHaveCount(0);
	await expect(page.getByRole('tab', { name: /q3-splits-review/ })).toBeVisible();
});

test('Ctrl+Enter opens beside; Shift+Enter starts a session with the text', async ({ page }) => {
	await boot(page);
	await page.getByTestId('title-search').click();
	await page.keyboard.type('/rules');
	await expect(row(page, 'split-rules.md, docs')).toBeVisible();
	await page.keyboard.press('Control+Enter');
	await expect(page.getByRole('toolbar', { name: 'split-rules.md' })).toBeVisible();
	await expect(page.getByTestId('home-today')).toBeVisible();

	await page.getByTestId('title-search').click();
	await page.keyboard.type('fix the totals');
	await expect(search(page).getByText('Nothing matches “fix the totals”.')).toBeVisible();
	await expect(page.getByTestId('search-start')).toContainText(
		'Start a session with “fix the totals”'
	);
	await page.keyboard.press('Shift+Enter');
	await expect
		.poll(async () =>
			(await invokedCommands(page)).some(
				(c) => c.cmd === 'pty_spawn' && JSON.stringify(c.args).includes('fix the totals')
			)
		)
		.toBe(true);
});

test('Tab stays inside, and the buttons narrow the list', async ({ page }) => {
	await boot(page);
	await page.getByTestId('title-search').click();
	await page.keyboard.press('Shift+Tab');
	await expect(search(page).getByRole('button', { name: 'Close' })).toBeFocused();
	await page.keyboard.press('Tab');
	await expect(search(page).getByRole('combobox')).toBeFocused();
	await search(page).getByRole('button', { name: 'Actions only' }).click();
	await expect(search(page).getByRole('combobox')).toHaveValue('>');
	await expect(group(page, 'actions')).toContainText('New terminal');
	for (const gone of ['coming soon', 'use Files mode', 'Inbox', 'Finance', 'Outbox']) {
		await expect(group(page, 'actions')).not.toContainText(gone);
	}
});

test('560 px wide: fits, and the row names stay readable', async ({ page }, testInfo) => {
	await boot(page);
	await page.setViewportSize({ width: 560, height: 700 });
	await page.keyboard.press('Control+k');
	await page.keyboard.type('split');
	await expect(group(page, 'files')).toBeVisible();
	const box = (await search(page).boundingBox())!;
	expect(box.x).toBeGreaterThanOrEqual(0);
	expect(box.x + box.width).toBeLessThanOrEqual(560);
	expect(box.y + box.height).toBeLessThanOrEqual(700);
	await page.screenshot({ path: shotPath(testInfo, 'search-narrow.png') });
});

for (const mode of ['dark', 'light'] as const) {
	test(`screenshots (${mode})`, async ({ page }, testInfo) => {
		await boot(page, mode);
		await page.getByTestId('title-search').click();
		await expect(group(page, 'files')).toBeVisible();
		await page.screenshot({ path: shotPath(testInfo, `search-recent-${mode}.png`) });
		await page.keyboard.type('split');
		await expect(group(page, 'files')).toBeVisible();
		await page.screenshot({ path: shotPath(testInfo, `search-${mode}.png`) });
	});
}
