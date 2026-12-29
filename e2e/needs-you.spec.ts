// The title row's "Needs you" button and panel, end to end against the mocked
// host: one list for the count and the panel, worked from the keyboard alone,
// and an answer given elsewhere leaving on its own.

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import { installTauriMock, MOCK_PROJECTS } from './fixtures/tauri-mock';

const NOW = Date.now();
const MIN = 60_000;
const PROJECT_ID = (MOCK_PROJECTS[0] as { id: string }).id;

function row(o: Record<string, unknown>) {
	return {
		body: '',
		action: null,
		source: 'iyke.hooks',
		dedupeKey: null,
		count: 1,
		createdAt: NOW,
		updatedAt: NOW,
		readAt: null,
		resolvedAt: null,
		projectId: PROJECT_ID,
		...o,
	};
}
function ask(text: string, says: string | null = null) {
	return { tool: 'Bash', text, clipped: false, says, cwd: '/home/e2e/royalti-co' };
}
const GATED = row({
	id: 1,
	kind: 'permission',
	title: 'claude wants to run a command',
	createdAt: NOW - 70_000,
	updatedAt: NOW - 70_000,
	action: {
		kind: 'permission.decide',
		requestId: 'r-1',
		terminalId: 't-1',
		ask: ask(
			'bun run db:migrate && bun run db:seed --only artists,assets,splits',
			'Update the database'
		),
	},
});
const IN_TERMINAL = row({
	id: 2,
	kind: 'permission',
	title: 'Claude is asking',
	createdAt: NOW - 30_000,
	updatedAt: NOW - 30_000,
	dedupeKey: 'permission:terminal:t-2',
	action: {
		kind: 'open.terminal',
		terminalId: 't-2',
		ask: ask('git push origin fix/split-rounding'),
	},
});
const FAILED = row({
	id: 3,
	kind: 'run_failed',
	title: 'nightly failed at step 3 of 5',
	body: '429 from registry · Catalogue sync',
	createdAt: NOW - 200 * MIN,
	updatedAt: NOW - 200 * MIN,
	action: { kind: 'open.chi_run', runId: 'run-1', status: 'failed' },
});
const SPEND = row({
	id: 6,
	kind: 'system',
	title: '@nightly reached the spending limit',
	body: '$25.10 of $25.00 spent this month. New turns wait until you answer.',
	source: 'spending',
	projectId: null,
	createdAt: NOW - 5 * MIN,
	updatedAt: NOW - 5 * MIN,
	action: { kind: 'spending.decide', requestId: 'sp-1', limitUsd: 25 },
});
const NEWS = [
	row({ id: 4, kind: 'run_finished', title: 'docs finished: weekly status page' }),
	row({ id: 5, kind: 'update', title: 'Git has an update' }),
];

const list = (rows: unknown[]) => ({
	__byArg: { key: 'needsYou', values: { true: rows }, fallback: NEWS },
});

function shotPath(testInfo: TestInfo, name: string): string {
	const dir = process.env.NEEDS_YOU_SCREENSHOT_DIR;
	return dir ? path.join(dir, name) : testInfo.outputPath(name);
}

async function boot(page: Page, rows: unknown[], mode: 'dark' | 'light' = 'dark') {
	await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
	}, mode);
	await installTauriMock(page, {
		responses: {
			notifications_list: list(rows),
			permission_decide: {},
			notifications_mark_read: 1,
			seats_list: [],
			spending_answer: null,
		},
	});
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await expect(page.getByTestId('needs-you-button')).toBeVisible({ timeout: 60_000 });
}

/** The host's list changes, then says so: what an answer elsewhere looks like. */
async function hostNowHas(page: Page, rows: unknown[]) {
	await page.evaluate((answer) => {
		const host = (window as never as { __IKENGA_E2E__: Record<string, (...a: unknown[]) => void> })
			.__IKENGA_E2E__;
		host.respond!('notifications_list', answer);
		host.emit!('notifications://changed', { reason: 'resolved', id: null });
	}, list(rows) as unknown);
}

test('the panel is worked from the keyboard, and focus comes back', async ({ page }) => {
	await boot(page, [GATED, IN_TERMINAL, FAILED]);
	const button = page.getByTestId('needs-you-button');
	const panel = page.getByTestId('needs-you-panel');
	const rowOf = (id: number) => panel.locator(`[data-needs-you-row="${id}"]`);
	await expect(button).toHaveText('3 need you');

	await page.getByTestId('title-search').focus();
	await page.keyboard.press('Control+Shift+U');
	await expect(rowOf(1)).toBeFocused();
	await expect(panel.locator('[data-needs-you-row]')).toHaveCount(3);
	await page.keyboard.press('ArrowDown');
	await expect(rowOf(2)).toBeFocused();
	await page.keyboard.press('ArrowUp');
	await page.keyboard.press('a');
	await expect(rowOf(1)).toContainText('Allowed');
	const decided = await page.evaluate(() =>
		(
			window as never as { __IKENGA_E2E__: { calls: { cmd: string; args: unknown }[] } }
		).__IKENGA_E2E__.calls.filter((c) => c.cmd === 'permission_decide')
	);
	expect(decided).toHaveLength(1);
	expect(decided[0]!.args).toMatchObject({ decision: 'allow_once' });

	await page.keyboard.press('Escape');
	await expect(panel).toHaveCount(0);
	await expect(page.getByTestId('title-search')).toBeFocused();
});

test('a request answered in its terminal leaves the button and the panel by itself', async ({
	page,
}) => {
	await boot(page, [GATED, IN_TERMINAL]);
	const button = page.getByTestId('needs-you-button');
	await button.click();
	await expect(page.locator('[data-needs-you-row]')).toHaveCount(2);
	await hostNowHas(page, [GATED]);
	await expect(button).toHaveText('1 needs you');
	await expect(page.locator('[data-needs-you-row]')).toHaveCount(1);
	await hostNowHas(page, []);
	await expect(button).toHaveText('Nothing waiting');
	await expect(page.getByText('Nothing is waiting on you.')).toBeVisible();
});

test('a request to spend more waits here and on Home, and is answered by an amount', async ({
	page,
}, testInfo) => {
	await boot(page, [SPEND]);
	const button = page.getByTestId('needs-you-button');
	await expect(button).toHaveText('1 needs you');
	await expect(page.getByRole('button', { name: 'Keep it stopped' })).toBeVisible();
	await page.screenshot({ path: shotPath(testInfo, 'spending-request-home.png') });
	await button.click();
	const request = page.locator('[data-needs-you-row="6"]');
	await expect(request).toContainText('@nightly reached the spending limit');
	await page.screenshot({ path: shotPath(testInfo, 'spending-request-panel.png') });
	await request.getByLabel('More this month, in dollars').fill('10');
	await request.getByRole('button', { name: 'Allow $10 more this month' }).click();
	await expect(request).toContainText('Allowed $10 more this month');
	const answers = await page.evaluate(() =>
		(
			window as never as { __IKENGA_E2E__: { calls: { cmd: string; args: unknown }[] } }
		).__IKENGA_E2E__.calls.filter((c) => c.cmd === 'spending_answer')
	);
	expect(answers.map((c) => c.args)).toEqual([
		{ request_id: 'sp-1', decision: { kind: 'allow', extra_usd: 10 } },
	]);
});

test('the title row fits a narrow window: search gives way, the button never does', async ({
	page,
}) => {
	await page.setViewportSize({ width: 760, height: 600 });
	await boot(page, [GATED]);
	const button = page.getByTestId('needs-you-button');
	const box = (await button.boundingBox())!;
	expect(box.x + box.width).toBeLessThanOrEqual(760);
	const search = (await page.getByTestId('title-search').boundingBox())!;
	expect(search.x + search.width).toBeLessThanOrEqual(box.x);
	await button.click();
	const panel = (await page.getByTestId('needs-you-panel').boundingBox())!;
	expect(panel.x).toBeGreaterThanOrEqual(0);
	expect(panel.x + panel.width).toBeLessThanOrEqual(760);
});

for (const mode of ['dark', 'light'] as const) {
	test(`screenshots (${mode})`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await boot(page, [GATED, IN_TERMINAL, FAILED], mode);
		await page.getByTestId('needs-you-button').click();
		await expect(page.locator('[data-needs-you-row]')).toHaveCount(3);
		await page.screenshot({ path: shotPath(testInfo, `needs-you-${mode}.png`) });
		await hostNowHas(page, []);
		await expect(page.getByTestId('needs-you-button')).toHaveText('Nothing waiting');
		await page.screenshot({ path: shotPath(testInfo, `needs-you-empty-${mode}.png`) });
	});
}
