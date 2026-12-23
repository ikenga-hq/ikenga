// The question before Ikenga goes, against a mocked host. What Rust does with
// the answers is tested in `src-tauri/src/quit.rs`.

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import {
	emitHostEvent,
	installTauriMock,
	invokedCommands,
	MOCK_APP_LOCK_LOCKED,
	type MockResponses,
	seatResponses,
	seatTerminalResponses,
	setMockResponse,
} from './fixtures/tauri-mock';

const HOST: MockResponses = {
	...seatResponses(),
	...seatTerminalResponses(),
	project_artifacts_walk: [],
	notifications_list: [],
	git_status: null,
	chi_list: [],
	session_list: [],
	quit_schedules: [],
	window_list: [{ label: 'main', kind: 'workspace', surface_set: [], project_id: null }],
};
const QUIET: MockResponses = { ...HOST, pty_terminal_list: [], seats_list: [] };
const BUSY: MockResponses = {
	...HOST,
	session_list: [
		{ id: 's1', engine_id: 'claude-code', title: 'Largest remainder', state: 'running', cwd: '/w' },
	],
	chi_list: [{ run_id: 'r1', engine_id: 'codex', status: 'running', brief: 'Check the splits' }],
	quit_schedules: [{ pkg_id: 'com.ikenga.pulse', cron_id: 'nightly-pulse' }],
};

async function boot(page: Page, host: MockResponses, mode: 'dark' | 'light' = 'dark') {
	await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi']));
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
	}, mode);
	await installTauriMock(page, { responses: host });
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await expect(page.getByRole('main')).toBeVisible({ timeout: 60_000 });
}
const count = async (page: Page, cmd: string) =>
	(await invokedCommands(page)).filter((c) => c.cmd === cmd).length;
const ask = (page: Page) => page.getByRole('dialog', { name: /Ikenga\?$/ });
async function shot(page: Page, info: TestInfo, name: string) {
	const dir = process.env.CHANGES_SCREENSHOT_DIR;
	await page.screenshot({ path: dir ? path.join(dir, name) : info.outputPath(name) });
}

for (const mode of ['dark', 'light'] as const) {
	test(`says what runs and what becomes of it (${mode})`, async ({ page }, info) => {
		await boot(page, BUSY, mode);
		if (mode === 'dark') {
			await expect(page.locator('[data-seg="unseen"]')).toHaveText('2 running, not open');
		}
		await emitHostEvent(page, 'quit://ask', 1);
		await expect(ask(page)).toContainText('2 terminals at work');
		await expect(ask(page)).toContainText('Largest remainder');
		await expect(ask(page)).toContainText('Check the splits');
		await expect(ask(page)).toContainText('nightly-pulse');
		await shot(page, info, `quit-${mode}.png`);
		expect(await count(page, 'quit_heard')).toBe(1);
		expect(await count(page, 'quit_go')).toBe(0);
	});
}

test('Enter and Escape stay; only a person’s Quit goes', async ({ page }) => {
	await boot(page, BUSY);
	for (const key of ['Enter', 'Escape']) {
		await emitHostEvent(page, 'quit://ask', 1);
		await expect(ask(page).getByRole('button', { name: 'Cancel' })).toBeFocused();
		await page.keyboard.press(key);
		await expect(ask(page)).toHaveCount(0);
	}
	await expect.poll(() => count(page, 'quit_stay')).toBe(2);
	await emitHostEvent(page, 'quit://ask', 3);
	const quit = ask(page).getByRole('button', { name: 'Quit' });
	await quit.evaluate((el) => (el as HTMLElement).click());
	await page.waitForTimeout(300);
	await expect(ask(page)).toBeVisible();
	expect(await count(page, 'quit_go')).toBe(0);
	await quit.click();
	await expect.poll(() => count(page, 'quit_go')).toBe(1);
});

test('nothing running: the menu’s Quit goes at once, for a person only', async ({ page }) => {
	await boot(page, QUIET);
	const open = async () => {
		await page.getByTestId('native-menu-button').click();
		await page.getByRole('menuitem', { name: 'Ikenga', exact: true }).click();
		return page.getByRole('menuitem', { name: 'Quit Ikenga' });
	};
	const item = await open();
	await item.evaluate((el) => (el as HTMLElement).click());
	await page.waitForTimeout(300);
	expect(await count(page, 'quit_go')).toBe(0);
	await item.click();
	await expect.poll(() => count(page, 'quit_go')).toBe(1);
	expect(await count(page, 'plugin:process|exit')).toBe(0);
	await expect(ask(page)).toHaveCount(0);
});

test('what starts while the question is up is asked about too', async ({ page }) => {
	await boot(page, { ...QUIET, chi_list: BUSY.chi_list });
	await emitHostEvent(page, 'quit://ask', 1);
	await expect(ask(page)).toContainText('1 run in progress');
	await setMockResponse(page, 'session_list', BUSY.session_list);
	await ask(page).getByRole('button', { name: 'Quit' }).click();
	await expect(ask(page).getByRole('status')).toContainText('since you answered');
	await expect(ask(page).getByRole('button', { name: 'Cancel' })).toBeFocused();
	expect(await count(page, 'quit_go')).toBe(0);
});

test('while Ikenga is locked it names nothing, and leaves the asking to Rust', async ({ page }) => {
	await page.addInitScript(() => localStorage.clear());
	await installTauriMock(page, { responses: { ...BUSY, app_lock_status: MOCK_APP_LOCK_LOCKED } });
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await expect(page.locator('[data-state="locked"]')).toBeVisible({ timeout: 60_000 });
	await emitHostEvent(page, 'quit://ask', 1);
	await page.waitForTimeout(500);
	expect(await count(page, 'quit_heard')).toBe(0);
	await expect(page.getByText('Largest remainder')).toHaveCount(0);
});
