// Home, end to end against the mocked host: busy, quiet and first-use pages,
// the widget canvas behind Customize, project switching, and narrow windows.

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import {
	artifactScan,
	installTauriMock,
	MOCK_SEAT_PROJECT,
	MOCK_SEATS,
	type MockResponses,
	seatResponses,
	seatTerminalResponses,
} from './fixtures/tauri-mock';

const NOW = Date.now();
const MIN = 60_000;
const ROOT = MOCK_SEAT_PROJECT.root_path;
type Host = Record<string, (...args: unknown[]) => void>;

const ASK = {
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
		ask: { tool: 'Bash', text: 'bun run db:migrate', clipped: false, says: null, cwd: ROOT },
	},
};
const FAILED = {
	...ASK,
	id: 2,
	kind: 'run_failed',
	title: 'nightly failed at step 3 of 5',
	body: '429 from registry · Catalogue sync',
	createdAt: NOW - 200 * MIN,
	updatedAt: NOW - 200 * MIN,
	action: { kind: 'open.chi_run', runId: 'run-1', status: 'failed' },
};
const needs = (rows: unknown[]) => ({
	__byArg: { key: 'needsYou', values: { true: rows }, fallback: [] },
});
const artifact = (name: string, kind: string, minutesAgo: number) => ({
	path: `${ROOT}/artifacts/${name}.html`,
	name,
	kind,
	version: null,
	starred: false,
	has_manifest: true,
	modified_at: NOW - minutesAgo * MIN,
	size_bytes: 1000,
});
const JOBS = {
	ok: true,
	daemon_up: true,
	daemon_pid: 1,
	jobs: [
		{
			id: 'sync',
			label: 'Catalogue sync',
			schedule: '0 2 * * *',
			schedule_dialect: '5f',
			timezone: 'UTC',
			enabled: true,
			command: 'sync',
			mode: 'script',
			model: null,
			agent: null,
			_disabledReason: null,
			state: { nextRunAtMs: null, lastRunAtMs: NOW - 200 * MIN, lastStatus: 'failed' },
		},
	],
};
const todo = (id: string, title: string, status = 'open') => ({
	id,
	scope: `project:${MOCK_SEAT_PROJECT.id}`,
	title,
	body: null,
	status,
	tags: [],
	blocker_id: null,
	assignee: null,
	created_at: NOW,
	updated_at: NOW,
	completed_at: null,
});

const BUSY: MockResponses = {
	chi_list: [],
	...seatResponses(),
	...seatTerminalResponses(),
	notifications_list: needs([ASK, FAILED]),
	project_artifacts_scan: artifactScan([
		artifact('royalti-pulse', 'dashboard', 0),
		artifact('q3-splits-review', 'report', 40),
	]),
	agent_ops_list_jobs: JOBS,
};
const QUIET: MockResponses = {
	chi_list: [],
	...seatResponses(MOCK_SEATS.filter((s) => (s as { name: string }).name === 'docs')),
	notifications_list: needs([]),
	project_artifacts_scan: artifactScan([]),
};

function shotPath(testInfo: TestInfo, name: string): string {
	const dir = process.env.HOME_SCREENSHOT_DIR;
	return dir ? path.join(dir, name) : testInfo.outputPath(name);
}

async function boot(
	page: Page,
	responses: MockResponses,
	opts: { mode?: 'dark' | 'light'; todos?: unknown[]; storage?: Record<string, string> } = {}
) {
	const mode = opts.mode ?? 'dark';
	await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
	await page.addInitScript(
		([m, storage]) => {
			localStorage.setItem(
				'ikenga.theme',
				JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
			);
			localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi', 'obi']));
			for (const [k, v] of Object.entries(storage as Record<string, string>)) {
				if (localStorage.getItem(k) === null) localStorage.setItem(k, v);
			}
		},
		[mode, opts.storage ?? {}] as const
	);
	await installTauriMock(page, { responses });
	// After the mock, which blocks every outside host: the newest route wins.
	await page.route('http://iyke.e2e.invalid/**', (route) =>
		route.fulfill({
			contentType: 'application/json',
			headers: {
				'access-control-allow-origin': '*',
				'access-control-allow-headers': 'authorization, content-type',
			},
			body: JSON.stringify({ scope: '', todos: opts.todos ?? [], scratchpads: [] }),
		})
	);
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await expect(page.getByTestId('needs-you-button')).toBeVisible({ timeout: 60_000 });
	await page.mouse.move(700, 600);
}

/** What an agent's hooks report while it works. */
async function agentUses(page: Page, terminalId: string, tool: string) {
	await page.evaluate(
		([id, name]) => {
			const host = (window as never as { __IKENGA_E2E__: Host }).__IKENGA_E2E__;
			for (const hook_event_name of ['UserPromptSubmit', 'PreToolUse']) {
				host.emit!('hooks://event', { ikenga_terminal_id: id, hook_event_name, tool_name: name });
			}
		},
		[terminalId, tool]
	);
}

const home = (page: Page) => page.getByTestId('home-today');
const section = (page: Page, id: string) => page.locator(`[data-home-section="${id}"]`);

async function noSidewaysScroll(page: Page) {
	// Polled: opening the sidebar resizes the pane over a few frames.
	await expect
		.poll(() =>
			page.evaluate(() => {
				const el = document.querySelector('[data-testid="home-today"]')!;
				const limit = el.getBoundingClientRect().right + 1;
				const beyond = [...el.querySelectorAll('*')]
					.filter((c) => c.getBoundingClientRect().right > limit)
					.map((c) => c.outerHTML.slice(0, 120));
				return { beyond, scrolls: el.scrollWidth > el.clientWidth };
			})
		)
		.toEqual({ beyond: [], scrolls: false });
}

test('busy: what needs you leads, and an answer is given in place', async ({ page }) => {
	await boot(page, BUSY, { todos: [todo('a', 'Review WP-64 diff'), todo('b', 'Old', 'done')] });
	await expect(home(page).getByRole('heading', { level: 1 })).toHaveText('Two things need you');
	await expect(home(page).locator('[data-home-needs]')).toHaveCount(2);
	await expect(page.getByTestId('needs-you-button')).toHaveText('2 need you');
	// The session with a request waiting is not also "working".
	await agentUses(page, 'e2e-term-1', 'Bash');
	await expect(section(page, 'working')).toContainText('@review');
	await expect(section(page, 'working')).toContainText('running a command');
	await expect(section(page, 'working')).toContainText('codex');
	await expect(section(page, 'working')).not.toContainText('@lead');
	await expect(section(page, 'came-out')).toContainText('royalti-pulse');
	await expect(section(page, 'next')).toContainText('1 to-do');
	await expect(section(page, 'scheduled')).toContainText('Catalogue sync');
	await expect(section(page, 'pick-up')).toHaveCount(0);

	await home(page).getByRole('button', { name: 'Allow once' }).click();
	await expect(home(page).locator('[data-home-needs="1"]')).toContainText('Allowed');
});

test('quiet: the start box and what to pick up; one instruction box at a time', async ({
	page,
}) => {
	await boot(page, QUIET);
	await expect(home(page).getByRole('heading', { level: 1 })).toHaveText('Nothing needs you');
	const box = home(page).getByRole('textbox', { name: 'Dispatch an instruction' });
	await expect(box).toHaveAttribute('placeholder', 'What should happen next?');
	await expect(
		section(page, 'pick-up').getByRole('button', { name: 'Resume @docs' })
	).toBeVisible();

	await box.fill('Fix the totals');
	await page.keyboard.press('Escape');
	await page.keyboard.press('Control+j');
	await expect(page.getByRole('complementary', { name: 'Chi companion' })).toBeVisible();
	// The words moved with the box.
	await expect(page.getByRole('textbox', { name: 'Dispatch an instruction' })).toHaveCount(1);
	await expect(box).toHaveCount(0);
	await expect(page.getByRole('textbox', { name: 'Dispatch an instruction' })).toHaveValue(
		'Fix the totals'
	);
});

test('first use: says what this page is for, and shows no empty sections', async ({ page }) => {
	await boot(page, { ...QUIET, ...seatResponses([]) });
	await expect(page.getByTestId('home-first-use')).toBeVisible();
	await expect(page.locator('[data-home-section]')).toHaveCount(0);
});

test('Customize opens the widgets and comes back; choosing them sticks', async ({ page }) => {
	await boot(page, QUIET);
	const canvas = page.getByLabel('Obi home canvas');
	await home(page).getByRole('button', { name: 'Customize' }).click();
	await expect(canvas).toBeVisible();
	await page.getByRole('button', { name: 'Back to Home' }).click();
	await expect(home(page)).toBeVisible();
	await home(page).getByRole('button', { name: 'Customize' }).click();
	await page.getByRole('button', { name: 'Use as my Home' }).click();
	await page.reload();
	await expect(canvas).toBeVisible({ timeout: 60_000 });
	await page.getByRole('button', { name: 'Use the new Home' }).click();
	await expect(home(page)).toBeVisible();
});

test('a canvas someone arranged survives the update', async ({ page }) => {
	const layout = [{ id: 'quick', kind: 'quick', x: 48, y: 60, w: 400, h: 240 }];
	await boot(page, QUIET, { storage: { 'ikenga:home:layout': JSON.stringify(layout) } });
	await expect(page.getByLabel('Obi home canvas')).toBeVisible();
	await expect(home(page)).toHaveCount(0);
	await page.getByRole('button', { name: 'Use the new Home' }).click();
	await expect(home(page)).toBeVisible();
	const kept = await page.evaluate(() => localStorage.getItem('ikenga:home:layout'));
	expect(JSON.parse(kept!)).toEqual(layout);
});

test('1024 px: nothing scrolls sideways and the sidebar is a button away', async ({
	page,
}, testInfo) => {
	await page.setViewportSize({ width: 1024, height: 700 });
	await boot(page, BUSY, { todos: [todo('a', 'Review WP-64 diff')] });
	await expect(home(page).locator('[data-home-needs]')).toHaveCount(2);
	await noSidewaysScroll(page);
	await page.screenshot({ path: shotPath(testInfo, 'home-narrow.png') });
	const sidebar = page.getByRole('navigation', { name: 'Explorer sidebar' });
	await expect(sidebar).toHaveCount(0);
	await home(page).getByRole('button', { name: 'Files and sessions' }).click();
	await expect(sidebar).toBeVisible();
	await noSidewaysScroll(page);
	// Making room again brings the sidebar back by itself.
	await page.keyboard.press('Control+b');
	await expect(sidebar).toHaveCount(0);
	await page.setViewportSize({ width: 1400, height: 800 });
	await expect(sidebar).toBeVisible();
});

for (const mode of ['dark', 'light'] as const) {
	test(`screenshots (${mode})`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await boot(page, BUSY, {
			mode,
			todos: [
				todo('a', 'Review WP-64 diff'),
				todo('b', 'Fix codex resume on restart', 'in_progress'),
			],
		});
		await agentUses(page, 'e2e-term-1', 'Bash');
		await expect(section(page, 'working')).toContainText('running a command');
		await expect(section(page, 'scheduled')).toBeVisible();
		await page.screenshot({ path: shotPath(testInfo, `home-busy-${mode}.png`) });
	});
	test(`quiet screenshot (${mode})`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await boot(page, QUIET, { mode, todos: [todo('a', 'Review WP-64 diff')] });
		await expect(section(page, 'pick-up')).toBeVisible();
		await page.screenshot({ path: shotPath(testInfo, `home-quiet-${mode}.png`) });
	});
}
