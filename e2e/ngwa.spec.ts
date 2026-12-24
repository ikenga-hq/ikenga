// Ngwa, end to end against the mocked host: one list with problems on top,
// filters in the sidebar, the Store and its install sheet, comparing, the
// system check, and the old addresses.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import { type FakePkg, installSignedRegistry } from './fixtures/signed-registry';
import {
	installTauriMock,
	MOCK_KERNEL_STATUS,
	MOCK_SEAT_PROJECT,
	type MockResponses,
	seatResponses,
} from './fixtures/tauri-mock';

const NOW = Date.now();
const MIN = 60_000;
type Item = Record<string, unknown> & { id: string; name: string };

/** The real snapshot shape, with the project the mock has open. */
const golden = JSON.parse(
	readFileSync(
		new URL('../src/lib/ngwa/__fixtures__/ngwa-snapshot.golden.json', import.meta.url),
		'utf8'
	)
		.replaceAll('proj-royalti', MOCK_SEAT_PROJECT.id)
		.replaceAll('C:/Users/x/', '/home/e2e/')
		.replaceAll('/home/x/', '/home/e2e/')
) as { items: Item[] };
const base = golden.items.find((i) => i.id === 'com.ikenga.git') as Item;
const GIT = {
	...base,
	display_name: 'Git',
	description: 'Branches, changes and history in a pane',
	version: '0.6.2',
	state: 'enabled',
	trust: {
		state: 'granted',
		signed: true,
		auto_trusted: false,
		review_pending: false,
		perms: {
			shell_execute: ['git'],
			fs_write_outside_sandbox: ['the open project'],
			net: ['https://api.github.com/**'],
			vault_keys: ['GITHUB_TOKEN'],
		},
		last_granted_at_ms: NOW,
	},
};
/** Two problems at once: it was stopped, and there is a newer one. */
const LINT = {
	...(golden.items.find((i) => i.id === 'com.example.lint') as Item),
	display_name: 'Lint',
	description: 'Checks code in this repo',
};
const snapshot = {
	...golden,
	as_of_ms: NOW,
	items: golden.items.map((i) => (i.id === GIT.id ? GIT : i.id === LINT.id ? LINT : i)),
};

const manifest = (id: string, name: string, over: Record<string, unknown> = {}) => ({
	id,
	name,
	version: '1.0.0',
	ikenga_api: '1',
	author: { name: 'Ikenga', key: 'ikenga' },
	...over,
});
const STORE: FakePkg[] = [
	{
		name: '@ikenga/pkg-git',
		version: '0.7.0',
		kind: 'app',
		description: 'Branches, changes and history in a pane',
		manifest: manifest('com.ikenga.git', 'Git'),
	},
	{
		name: '@ikenga/pkg-mail',
		version: '1.3.1',
		kind: 'app',
		description:
			'Read, sort and draft replies next to your agents. An agent can write a draft. Only you can send it.',
		size: 2_500_000,
		manifest: manifest('com.ikenga.mail', 'Mail', {
			permissions: {
				net: ['https://gmail.googleapis.com/**'],
				'vault.keys': ['GMAIL_TOKEN'],
				'sqlite.tables': ['email_messages', 'pkg_settings'],
			},
			requires: [{ kind: 'skill', name: 'mail-triage' }],
		}),
	},
	{
		name: '@ikenga/pkg-tasks',
		version: '1.5.0',
		kind: 'app',
		description: 'A shared list your agents can add to and finish',
		manifest: manifest('com.ikenga.tasks', 'Tasks'),
	},
	{
		name: '@ikenga/engine-gemini',
		version: '0.4.0',
		kind: 'engine',
		description: 'Runs sessions with the gemini program you already have',
		manifest: manifest('com.ikenga.engine-gemini', 'Gemini'),
	},
];
const PRIMITIVES = [
	{
		kind: 'skill',
		name: 'artifact-builder',
		version: '1.0.0',
		description: 'Builds a page you can open and share from a session',
		source: 'git',
		url: 'https://github.com/ikenga-hq/skills',
		publisher: 'Ikenga',
		ref: '9f31c2e0b1d2c3f4a5b6c7d8e9f0a1b2c3d4e5f6',
	},
];

const HOST: MockResponses = {
	chi_list: [],
	...seatResponses([]),
	ngwa_snapshot: snapshot,
	pkg_health_scan: [
		{
			id: 'com.ikenga.meetings',
			install_path: '/home/e2e/.ikenga/pkgs/com.ikenga.meetings',
			enabled: true,
			issue: { kind: 'manifest_missing' },
			detail: 'manifest.json: no such file',
		},
	],
	pkg_permission_violations_list: [1, 2].map((id) => ({
		id,
		pkg_id: LINT.id,
		scope_kind: 'http',
		attempted: 'https://registry.npmjs.org/',
		declared: '',
		occurred_at: NOW - id * 10 * MIN,
	})),
	claude_store_list: [],
	pkg_kernel_status: {
		...MOCK_KERNEL_STATUS,
		registries: {
			...MOCK_KERNEL_STATUS.registries,
			sidecar_supervisor: { entries: [] },
			cron: { entries: [] },
		},
	},
	agent_ops_list_jobs: {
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
				state: {
					nextRunAtMs: NOW + 600 * MIN,
					lastRunAtMs: NOW - 200 * MIN,
					lastStatus: 'failed',
					consecutiveErrors: 1,
					lastDurationMs: 1,
					totalCostUsd: null,
					totalRuns: 3,
					lastUsage: null,
				},
			},
		],
	},
	detect_agent: {
		__byArg: {
			key: 'agentId',
			values: {
				'claude-code': {
					id: 'claude-code',
					display: 'Claude Code',
					executable_path: '/usr/bin/claude',
					version: '2.1.4',
					authed: true,
					auth_hint: null,
					capabilities: {},
				},
			},
			fallback: null,
		},
	},
	pkg_settings_get: {
		pkg_id: GIT.id,
		schema: [
			{ key: 'branch', type: 'string', label: 'Default branch', default: 'main' },
			{ key: 'fetch', type: 'boolean', label: 'Fetch in the background', default: true },
			{
				key: 'every',
				type: 'number',
				label: 'Minutes between fetches',
				default: 5,
				description: 'Only while Ikenga is open.',
			},
			{ key: 'token', type: 'secret', label: 'GitHub key' },
		],
		values: {},
	},
	claude_config_load: { agents: [], skills: [], commands: [], hooks: [], mcps: [] },
};

function shotPath(testInfo: TestInfo, name: string): string {
	const dir = process.env.NGWA_SCREENSHOT_DIR;
	return dir ? path.join(dir, name) : testInfo.outputPath(name);
}

async function boot(
	page: Page,
	opts: {
		at?: string;
		mode?: 'dark' | 'light';
		responses?: MockResponses;
		store?: { tampered?: boolean } | false;
	} = {}
) {
	const mode = opts.mode ?? 'dark';
	await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
		localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi', 'obi']));
	}, mode);
	await installTauriMock(page, { responses: { ...HOST, ...opts.responses } });
	if (opts.store !== false) await installSignedRegistry(page, STORE, PRIMITIVES, opts.store);
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await expect(page.getByTestId('needs-you-button')).toBeVisible({ timeout: 60_000 });
	await go(page, opts.at ?? '/ngwa/installed');
}

/** Open an address the way a person can: in the pane's address bar. */
async function go(page: Page, address: string) {
	const bar = page.getByRole('textbox', { name: /address/i }).first();
	await bar.fill(address);
	await bar.press('Enter');
}

const sidebar = (page: Page) => page.getByRole('navigation', { name: 'Ngwa', exact: true });
const group = (page: Page, id: string) => page.locator(`[data-group="${id}"]`);
const calls = (page: Page, cmd: string) =>
	page.evaluate(
		(c) =>
			(
				window as never as { __IKENGA_E2E__: { calls: { cmd: string; args: unknown }[] } }
			).__IKENGA_E2E__.calls.filter((x) => x.cmd === c),
		cmd
	);

test('one list: problems first, each thing once, and filters in the sidebar', async ({ page }) => {
	await boot(page);
	const list = page.getByTestId('ngwa-installed');
	await expect(list.getByRole('heading', { level: 1 })).toHaveText('Installed');
	await expect(group(page, 'attention')).toContainText('groundwork');
	await expect(group(page, 'attention')).toContainText('Two copies');
	await expect(group(page, 'attention')).toContainText('com.ikenga.meetings');
	// Two copies of groundwork are one row, and it isn't under Skills as well.
	await expect(list.locator('[data-row]', { hasText: 'groundwork' })).toHaveCount(1);
	await expect(group(page, 'attention').locator('[data-row]', { hasText: 'Git' })).toContainText(
		'Update ready'
	);
	await expect(group(page, 'agents')).toContainText('reviewer');

	// The number beside "Needs attention" is that list's length.
	const attention = sidebar(page).getByRole('button', { name: /^Needs attention/ });
	const rows = await group(page, 'attention').locator('[data-row]').count();
	await expect(attention).toContainText(String(rows));
	await attention.click();
	await expect(list.getByRole('heading', { level: 1 })).toHaveText('Needs attention');
	await expect(list.locator('[data-row]')).toHaveCount(rows);
	await expect(attention).toHaveAttribute('aria-current', 'true');

	await sidebar(page)
		.getByRole('button', { name: /^Installed/ })
		.click();
	await sidebar(page)
		.getByRole('button', { name: /^Tools and hooks/ })
		.click();
	await expect(list.locator('[data-row]', { hasText: 'secret-scan.sh' })).toBeVisible();
	await expect(list.locator('[data-row]', { hasText: 'reviewer' })).toHaveCount(0);
	await sidebar(page).getByRole('searchbox', { name: 'Find equipment' }).fill('browser');
	await expect(list.locator('[data-row]')).toHaveCount(1);
});

test('the list works from the keyboard', async ({ page }) => {
	await boot(page);
	const find = sidebar(page).getByRole('searchbox', { name: 'Find equipment' });
	await expect(group(page, 'attention')).toBeVisible();
	await find.focus();
	await page.keyboard.press('ArrowDown');
	const row = page.locator('[data-row]:focus');
	await expect(row).toHaveCount(1);
	const first = await row.getAttribute('data-row');
	await page.keyboard.press('ArrowDown');
	await expect(row).not.toHaveAttribute('data-row', first as string);
	await page.keyboard.press('Home');
	await expect(row).toHaveAttribute('data-row', first as string);
	// The menu key opens what can be done; Escape goes back to the row.
	await page.locator('[data-row]', { hasText: 'reviewer' }).focus();
	await page.keyboard.press('Shift+F10');
	await expect(page.getByRole('menu')).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(page.getByRole('menu')).toHaveCount(0);
	await expect(page.locator('[data-row]:focus')).toContainText('reviewer');
});

test('two copies: compare them, and replacing one says it can’t be undone', async ({ page }) => {
	const text = {
		__byArg: {
			key: 'path',
			values: Object.fromEntries(
				golden.items
					.filter((i) => i.name === 'groundwork')
					.map((i) => {
						const p = (i.placements as { path: string }[])[0]?.path ?? '';
						const file = /SKILL\.md$/.test(p) ? p : `${p}/SKILL.md`;
						const mine = (i.scope as { kind: string }).kind === 'personal';
						return [
							file,
							`---\nname: groundwork\n---\n\n${mine ? '1. Carry on.' : '1. Stop.\n2. Wait.'}\n`,
						];
					})
			),
			fallback: '',
		},
	};
	await boot(page, { responses: { claude_config_read_file: text } });
	await page.locator('[data-row]', { hasText: 'groundwork' }).click();
	const side = page.getByRole('complementary', { name: 'Selected item' });
	await expect(side).toContainText('Two copies are installed');
	await side.getByRole('button', { name: 'Compare them' }).click();
	await expect(page.locator('[data-copies-count]')).toHaveText('1 of 1 file differs');
	await expect(sidebar(page).getByRole('button', { name: /^Copies/ })).toHaveAttribute(
		'aria-current',
		'true'
	);
	await page.getByRole('radio', { name: /copy everywhere It replaces/ }).check();
	await page.getByRole('button', { name: 'Replace my copy…' }).click();
	const ask = page.getByRole('dialog');
	await expect(ask).toContainText('Replace your personal groundwork?');
	await expect(ask.getByRole('button', { name: 'Cancel' })).toBeFocused();
	await page.keyboard.press('Escape');
	expect(await calls(page, 'claude_primitive_copy')).toHaveLength(0);
	// Keeping both takes it off the list of problems.
	await page.getByRole('radio', { name: /^Keep both/ }).check();
	await page.getByRole('button', { name: 'Keep both', exact: true }).click();
	await sidebar(page).getByRole('button', { name: 'Installed' }).click();
	await expect(group(page, 'attention')).not.toContainText('groundwork');
});

test('Store: pick, see what it asks for, allow it and choose where', async ({ page }) => {
	await boot(page, { at: '/ngwa/store' });
	const store = page.getByTestId('ngwa-store');
	await expect(group(page, 'updates')).toContainText('0.6.2 to 0.7.0');
	await expect(group(page, 'apps')).toContainText('Mail');
	await expect(group(page, 'skills')).toContainText('artifact-builder');
	await sidebar(page)
		.getByRole('button', { name: /^A git repository/ })
		.click();
	await expect(store.locator('[data-row]')).toHaveCount(1);
	await sidebar(page)
		.getByRole('button', { name: /^A git repository/ })
		.click();

	await store.locator('[data-row]', { hasText: 'Mail' }).click();
	const side = page.locator('[data-storesheet]');
	await expect(side).toContainText('gmail.googleapis.com');
	await expect(side).toContainText('GMAIL_TOKEN');
	await expect(side).toContainText(
		'It does not ask to run programs or to write files outside its own folder.'
	);
	await side.getByRole('button', { name: 'Install Mail' }).click();
	const sheet = page.getByRole('dialog', { name: 'Install Mail?' });
	// A table Ikenga keeps is said to be refused; it stands in no one's way.
	await expect(
		sheet.locator('li', { hasText: 'pkg_settings' }).getByText(/keeps to itself. It won’t get it/)
	).toBeVisible();
	const allow = sheet.getByRole('button', { name: 'Allow and install' });
	await expect(sheet.getByRole('checkbox')).toHaveCount(0);
	await expect(sheet).toContainText('gmail.googleapis.com');
	await expect(sheet).toContainText('GMAIL_TOKEN');
	// Nothing on it has the focus, so a stray Enter installs nothing.
	await expect(sheet).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(sheet).toBeVisible();
	expect(await calls(page, 'pkg_install_from_registry')).toHaveLength(0);
	await expect(allow).toBeEnabled();
	await sheet.getByRole('radio', { name: /Every project/ }).check();
	await allow.click();
	await expect(sheet).toHaveCount(0);
	await expect
		.poll(async () => (await calls(page, 'pkg_install_from_registry')).length)
		.toBeGreaterThan(0);
	expect(JSON.stringify(await calls(page, 'pkg_install_from_registry'))).toContain('workspace');
});

test('Store: unreachable and tampered lists say which, and show nothing false', async ({
	page,
}) => {
	await boot(page, { at: '/ngwa/store', store: false });
	await expect(page.locator('[data-index-error="offline"]')).toBeVisible();
	await expect(page.locator('[data-store-empty]')).toHaveCount(0);
});

test('a list that fails its signature is not shown', async ({ page }) => {
	await boot(page, { at: '/ngwa/store', store: { tampered: true } });
	await expect(page.locator('[data-index-error="signature"]')).toBeVisible();
	await expect(page.locator('[data-row]', { hasText: 'Mail' })).toHaveCount(0);
});

test('compare: by project, by engine, only differences', async ({ page }) => {
	await boot(page);
	await sidebar(page).getByRole('button', { name: 'Compare across projects' }).click();
	const view = page.getByTestId('ngwa-compare');
	await expect(view.getByRole('heading', { level: 1 })).toHaveText('Compare across projects');
	await expect(view.locator('[data-cell$="groundwork|personal"]')).toHaveText('On, hidden in 1');
	await view.getByRole('button', { name: /^Only differences/ }).click();
	await expect(view.locator('[data-row$=":reviewer"]')).toHaveCount(0);
	await view.getByRole('button', { name: 'Engines' }).click();
	await expect(view.getByRole('heading', { level: 1 })).toHaveText('Compare across engines');
	await view.getByRole('button', { name: /^All/ }).click();
	await view.locator('[data-cell]').first().click();
	await expect(page.getByRole('menu')).toBeVisible();
});

test('system check: what is broken, what was stopped, and the rest', async ({ page }) => {
	await boot(page, { at: '/ngwa/health' });
	const view = page.getByTestId('ngwa-check');
	await expect(view.getByRole('heading', { level: 1 })).toHaveText('2 things are broken');
	await expect(view).toContainText('Catalogue sync failed at');
	await expect(view.locator('[data-stopped]')).toContainText('registry.npmjs.org, twice');
	await view.getByRole('button', { name: /^Engines/ }).click();
	await expect(view.locator('[data-engine="claude"]')).toContainText('Found and signed in');
});

test('every old address still opens the right page', async ({ page }) => {
	await boot(page);
	const h1 = page.locator('.view-ngwa').getByRole('heading', { level: 1 });
	for (const [address, title] of [
		['/ngwa', 'Installed'],
		['/packages', 'Installed'],
		['/packages?filter=updates', 'Updates'],
		['/packages?filter=review', 'Needs attention'],
		['/packages?filter=store', 'Store'],
		['/packages/browse', 'Store'],
		['/claude?kind=skills', 'Installed'],
		['/ngwa/store?kind=engine', 'Store'],
		['/ngwa/scopes', 'Compare across projects'],
		['/ngwa/create?kind=hook', 'Create'],
		['/settings/pkg-health', /broken|checked|Checking/],
		// A package id reads like a file name; it is a page.
		['/ngwa/item/com.ikenga.git', 'Git'],
	] as const) {
		await go(page, address);
		await expect(h1, address).toHaveText(title);
	}
	await go(page, '/ngwa/health?section=data');
	await expect(page.getByRole('heading', { name: 'Storage and backup' }).first()).toBeVisible();
});

test('settings of a package are saved when the field is left', async ({ page }) => {
	await boot(page, { at: '/ngwa/item/com.ikenga.git?tab=settings' });
	const branch = page.getByLabel('Default branch');
	await branch.fill('trunk');
	expect(await calls(page, 'pkg_settings_set')).toHaveLength(0);
	await branch.press('Tab');
	await expect.poll(async () => (await calls(page, 'pkg_settings_set')).length).toBe(1);
});

test('a narrow window: the menu is a button, and nothing scrolls sideways', async ({ page }) => {
	await page.setViewportSize({ width: 1024, height: 800 });
	await boot(page);
	await page.getByRole('button', { name: 'Ngwa menu' }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Store', exact: true }).click();
	await expect(page.getByTestId('ngwa-store')).toBeVisible();
	for (const at of [
		'/ngwa/installed',
		'/ngwa/health',
		'/ngwa/create',
		'/ngwa/item/com.ikenga.git',
	]) {
		await go(page, at);
		await expect(page.locator('.view-ngwa h1')).toBeVisible();
		await expect
			.poll(() =>
				page.evaluate(() => {
					const el = document.querySelector('.view-ngwa') as HTMLElement;
					return el.scrollWidth - el.clientWidth;
				})
			)
			.toBeLessThanOrEqual(0);
	}
});

for (const mode of ['dark', 'light'] as const) {
	test(`screens: ${mode}`, async ({ page }, testInfo) => {
		await boot(page, { mode });
		const shot = async (name: string) => {
			await page.mouse.move(700, 895);
			await page.waitForTimeout(150);
			await page.screenshot({ path: shotPath(testInfo, `ngwa-${name}-${mode}.png`) });
		};
		await expect(group(page, 'attention')).toBeVisible();
		await page.locator('[data-row]', { hasText: 'groundwork' }).click();
		await shot('installed');
		await go(page, '/ngwa/store');
		await page.getByTestId('ngwa-store').locator('[data-row]', { hasText: 'Mail' }).click();
		await expect(page.locator('[data-storesheet]')).toContainText('GMAIL_TOKEN');
		await shot('store');
		await page.getByRole('button', { name: 'Install Mail' }).click();
		await expect(page.getByRole('dialog')).toBeVisible();
		await shot('install');
		await page.keyboard.press('Escape');
		await go(page, '/ngwa/item/com.ikenga.git');
		await expect(page.getByRole('heading', { level: 1, name: 'Git' })).toBeVisible();
		await shot('item');
		await go(page, '/ngwa/item/com.ikenga.git?tab=settings');
		await expect(page.getByLabel('Default branch')).toBeVisible();
		await shot('settings');
		await go(page, '/ngwa/scopes');
		await expect(page.locator('[data-cell]').first()).toBeVisible();
		await shot('compare');
		await go(page, '/ngwa/scopes?by=engines');
		await expect(page.getByRole('heading', { name: 'Compare across engines' })).toBeVisible();
		await shot('engines');
		await go(page, '/ngwa/health');
		await expect(page.locator('[data-stopped]')).toBeVisible();
		await shot('check');
		await go(page, '/ngwa/create?kind=hook');
		await expect(page.getByRole('heading', { name: 'Create', level: 1 })).toBeVisible();
		await shot('create');
	});
}
