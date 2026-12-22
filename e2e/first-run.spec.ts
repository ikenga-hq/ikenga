// First run, end to end against the mocked host: one page from a fresh
// install to a running session, without an engine, by keyboard, at phone-ish
// widths, and from every address it used to have.

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import {
	COMPLETED_ONBOARDING,
	installTauriMock,
	invokedCommands,
	MOCK_PROJECTS,
	MOCK_SETTINGS,
	type MockResponses,
	setMockResponse,
} from './fixtures/tauri-mock';

const ROOT = '/home/e2e/label-ops';
const agent = (id: string, over: Record<string, unknown> = {}) => ({
	id,
	display: id,
	executable_path: `/usr/bin/${id}`,
	version: '2.1.4',
	authed: true,
	auth_hint: null,
	capabilities: {
		streaming: true,
		tool_use: true,
		thinking: true,
		artifacts: true,
		mcp: true,
		session_resume: true,
	},
	...over,
});
const agents = (values: Record<string, unknown>) => ({
	__byArg: { key: 'agentId', values, fallback: null },
});
const folder = (name: string, minutesAgo: number) => ({
	path: `/home/e2e/code/${name}`,
	display_path: `/home/e2e/code/${name}`,
	path_verified: true,
	session_count: 3,
	last_modified_ms: Date.now() - minutesAgo * 60_000,
});

/** A new install: nothing about first run is stored. */
const FRESH: MockResponses = {
	settings_get_all: { 'updates.autoCheck': JSON.stringify(false) },
	detect_agent: agents({ 'claude-code': agent('claude-code') }),
	list_claude_projects: [folder('ikenga', 5), folder('site', 90)],
	project_create: { ...MOCK_PROJECTS[1], id: 'site', display_name: 'site' },
	chi_list: [],
};

async function boot(
	page: Page,
	responses: MockResponses = {},
	{ mode = 'dark', url = '/' }: { mode?: 'dark' | 'light'; url?: string } = {}
) {
	await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
	}, mode);
	await installTauriMock(page, { responses: { ...FRESH, ...responses } });
	await page.goto(url);
}

const firstRun = (page: Page) => page.getByTestId('first-run');
const engine = (page: Page) => page.locator('[data-first-run="engine"]');

async function shot(page: Page, info: TestInfo, name: string) {
	const dir = process.env.IKENGA_E2E_SHOTS;
	const file = dir ? path.join(dir, `firstrun-${name}.png`) : info.outputPath(`${name}.png`);
	await page.screenshot({ path: file });
}

for (const mode of ['dark', 'light'] as const) {
	test(`a new install starts its first session (${mode})`, async ({ page }, info) => {
		await boot(page, {}, { mode });
		await expect(firstRun(page).getByRole('heading', { level: 1 })).toHaveText(
			'Start your first session'
		);
		await expect(engine(page)).toHaveAttribute('data-state', 'ready');
		await page.getByRole('radio', { name: /Label Ops/ }).check({ force: true });
		await page.getByLabel('First instruction').fill('Read this project and tell me where to start');
		await shot(page, info, `ready-${mode}`);

		await page.getByRole('button', { name: 'Start session in Label Ops' }).click();
		await expect(page.getByRole('toolbar', { name: 'Title row' })).toBeVisible();
		await expect(firstRun(page)).toHaveCount(0);
		const spawned = (await invokedCommands(page)).filter((c) => c.cmd === 'pty_spawn');
		expect(spawned).toHaveLength(1);
		const args = JSON.stringify(spawned[0]?.args);
		expect(args).toContain(ROOT);
		expect(args).toContain('tell me where to start');
		// The session is the tab on screen, not one the restored layout wiped.
		await expect(page.locator('.xterm').first()).toBeVisible();
	});
}

test('no engine: says how to get one, checks again, and lets you look around', async ({
	page,
}, info) => {
	await boot(page, { detect_agent: null, list_claude_projects: [] });
	await expect(engine(page)).toHaveAttribute('data-state', 'none');
	await expect(engine(page).getByText('npm install -g @anthropic-ai/claude-code')).toBeVisible();
	await expect(page.getByRole('button', { name: /^Start session/ })).toBeDisabled();
	await shot(page, info, 'no-engine-dark');
	await page.getByRole('button', { name: 'See every engine' }).click();
	await shot(page, info, 'every-engine-dark');

	await setMockResponse(page, 'detect_agent', agents({ codex: agent('codex') }));
	await page.getByRole('button', { name: 'Check again' }).click();
	await expect(engine(page).getByRole('heading')).toHaveText('Codex is ready');

	await setMockResponse(page, 'detect_agent', null);
	await page.getByRole('button', { name: 'Look around first' }).click();
	await expect(page.getByTestId('home-today')).toBeVisible();
	expect((await invokedCommands(page)).some((c) => c.cmd === 'pty_spawn')).toBe(false);
	// Stored, so the next start goes straight in.
	const saved = (await invokedCommands(page))
		.filter((c) => JSON.stringify(c.args).includes('completedAt'))
		.at(-1);
	expect(JSON.stringify(saved?.args)).toMatch(/completedAt\\*":\s*\d+/);
});

test('signed out: signs in on the page', async ({ page }, info) => {
	await boot(
		page,
		{ detect_agent: agents({ 'claude-code': agent('claude-code', { authed: false }) }) },
		{ mode: 'light' }
	);
	await expect(engine(page).getByRole('heading')).toHaveText("Claude Code isn't signed in");
	await page.getByRole('button', { name: 'Sign in to Claude Code' }).click();
	await expect(engine(page).locator('.xterm')).toBeVisible();
	const spawn = (await invokedCommands(page)).find((c) => c.cmd === 'pty_spawn');
	expect(JSON.stringify(spawn?.args)).toContain('"/usr/bin/claude-code","login"');
	await shot(page, info, 'sign-in-light');
	await page.keyboard.press('F6');
	await expect(page.getByRole('button', { name: 'Close' })).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(engine(page).locator('.xterm')).toHaveCount(0);
});

test('the whole page works from the keyboard', async ({ page }) => {
	await boot(page);
	await expect(engine(page)).toHaveAttribute('data-state', 'ready');
	await page.keyboard.press('Tab');
	await expect(page.getByRole('button', { name: 'Use another engine' })).toBeFocused();
	await page.keyboard.press('Tab');
	await expect(page.getByRole('radio', { name: /Label Ops/ })).toBeFocused();
	await page.keyboard.press('ArrowDown');
	await expect(page.getByRole('radio', { name: /ikenga/ })).toBeChecked();
	await page.getByLabel('First instruction').focus();
	await page.keyboard.type('hello');
	await page.keyboard.press('Enter');
	await expect(firstRun(page)).toHaveCount(0);
	expect((await invokedCommands(page)).some((c) => c.cmd === 'project_create')).toBe(true);
});

test('a session that will not start says why and stays', async ({ page }) => {
	await boot(page, { pty_spawn: { __error: 'folder is gone' } });
	await page.getByRole('button', { name: 'Start session in Label Ops' }).click();
	await expect(page.getByRole('alert')).toContainText('Not started: folder is gone');
	await expect(firstRun(page)).toBeVisible();
});

test('old addresses open the page, or Home once set up', async ({ page }) => {
	await boot(page, {}, { url: '/onboarding/equipment' });
	await expect(firstRun(page)).toBeVisible();
	await expect(page).toHaveURL(/\/onboarding$/);
});

for (const url of ['/', '/onboarding', '/onboarding/look'])
	test(`someone who finished the old seven steps never sees it, at ${url}`, async ({ page }) => {
		const done = { ...COMPLETED_ONBOARDING, version: 3 };
		await boot(
			page,
			{ settings_get_all: { ...MOCK_SETTINGS, 'onboarding.state': JSON.stringify(done) } },
			{ url }
		);
		await expect(page.getByTestId('home-today')).toBeVisible();
		await expect(firstRun(page)).toHaveCount(0);
	});

test('opened again from Settings, and left again', async ({ page }) => {
	const done = { ...COMPLETED_ONBOARDING, version: 3 };
	await boot(
		page,
		{
			settings_get_all: { ...MOCK_SETTINGS, 'onboarding.state': JSON.stringify(done) },
			'plugin:dialog|message': 'Run setup',
		},
		{ url: '/settings/about' }
	);
	const again = page.locator('[data-setting="first-run"]').getByRole('button');
	await again.click();
	await expect(firstRun(page).getByRole('heading', { level: 1 })).toHaveText('Set up again');
	await page.getByRole('button', { name: 'Done' }).click();
	await expect(again).toBeVisible();
	// It doesn't come back by itself.
	await page.reload();
	await expect(page.getByTestId('needs-you-button')).toBeVisible();
	await expect(firstRun(page)).toHaveCount(0);
	await expect(page.getByRole('toolbar', { name: 'Title row' })).toBeVisible();
});

test('nothing scrolls sideways in a narrow window', async ({ page }, info) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await boot(page, { detect_agent: null });
	await page.getByRole('button', { name: 'See every engine' }).click();
	const wide = await firstRun(page).evaluate((el) =>
		[...el.querySelectorAll('*')]
			.filter((c) => c.getBoundingClientRect().right > el.clientWidth + 1)
			.map((c) => c.outerHTML.slice(0, 120))
	);
	expect(wide).toEqual([]);
	await shot(page, info, 'narrow-dark');
});
