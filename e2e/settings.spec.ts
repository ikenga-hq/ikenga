// Settings, end to end against the mocked host: nineteen pages in four groups,
// old addresses, search that leads to a control, and the pages that change
// something: permissions, services, keys, layout and notifications.

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import { fieldAnchor, SETTINGS_SECTIONS, settingsRoute } from '../src/shell/settings/nav';
import {
	artifactScan,
	installTauriMock,
	invokedCommands,
	MOCK_KERNEL_STATUS,
	MOCK_SEAT_PROJECT,
	type MockResponses,
	seatResponses,
	setMockResponse,
} from './fixtures/tauri-mock';

const NOW = Date.now();
const MIN = 60_000;
const ROOT = MOCK_SEAT_PROJECT.root_path;
const HOME = '/home/e2e/.claude/settings.json';

const rules = (shared: string[]) => ({
	files: [
		{
			file: 'user',
			path: HOME,
			exists: true,
			problem: null,
			allow: ['WebFetch(domain:docs.stripe.com)'],
			deny: ['Read(~/.ssh/**)'],
		},
		{
			file: 'shared',
			path: `${ROOT}/.claude/settings.json`,
			exists: true,
			problem: null,
			allow: shared,
			deny: ['Bash(git push --force:*)'],
		},
		{
			file: 'local',
			path: `${ROOT}/.claude/settings.local.json`,
			exists: false,
			problem: null,
			allow: [],
			deny: [],
		},
	],
});

const answer = (seq: number, target: string, over: object = {}) => ({
	seq,
	atMs: NOW - seq * 4 * MIN,
	kind: 'permission.decided',
	category: 'permission',
	principalId: 'p-1',
	actorName: 'E2E',
	deviceId: 'host',
	deviceName: 'studio-desktop',
	via: 'operator',
	subjectPrincipalId: null,
	subjectName: null,
	subjectDeviceId: null,
	subjectDeviceName: null,
	projectKey: null,
	target,
	remoteAddr: null,
	userAgent: null,
	detail: { decision: 'allow' },
	...over,
});

type Scope = 'personal' | 'project';
const keyFile = (kind: 'actions' | 'keybindings', scope: Scope, document: unknown) => ({
	kind,
	scope,
	path: `/${scope}/.ikenga/${kind}.json`,
	present: true,
	document,
	stale: false,
	validation: { errors: [], warnings: [] },
	error: null,
});
const keyScope = (scope: Scope, id: string, name: string) => ({
	scope,
	actions: keyFile('actions', scope, {
		version: 1,
		actions: [{ id, name, scope, run: { kind: 'open', url: '/home' } }],
	}),
	keybindings: keyFile('keybindings', scope, {
		version: 1,
		bindings: [{ key: 'mod+shift+u', command: id }],
	}),
});
/** Your key and the project's are the same one, so only one of them runs. */
const KEY_FILES = {
	personal: keyScope('personal', 'resume', 'Resume last session'),
	project: keyScope('project', 'checks', 'Run release checks'),
	projectId: MOCK_SEAT_PROJECT.id,
	projectRoot: ROOT,
	projectKeybindingsTrust: { hash: 'h', ruleCount: 1, state: 'trusted' },
	trustError: null,
};

const agent = (id: string, display: string, version: string, authed: boolean) => ({
	id,
	display,
	executable_path: `/usr/local/bin/${id}`,
	version,
	authed,
	auth_hint: authed ? null : 'Run it once to sign in',
	capabilities: {},
});

const spend = (id: string, name: string, over: object = {}) => ({
	id,
	name,
	spent_usd: 0,
	unpriced_runs: 0,
	limit_usd: null,
	limit_source: null,
	extra_usd: 0,
	state: 'ok',
	...over,
});
const own = (limit_usd: number) => ({ limit_usd, limit_source: 'own' });
const usual = (limit_usd: number) => ({ limit_usd, limit_source: 'default' });
const SPENDING = {
	month: '2026-12',
	month_ends_at: new Date(2027, 0, 1).getTime(),
	now: NOW,
	can_manage: true,
	me: 'p-1',
	defaults: { person_usd: 80, agent_usd: 25 },
	total_usd: 93.5,
	people: [
		spend('p-1', 'Ada', { spent_usd: 62.1, ...usual(80) }),
		spend('p-2', 'Tobi', { spent_usd: 31.4, ...own(40) }),
	],
	agents: [
		spend('lead', '@lead', { person_id: 'p-1', spent_usd: 21.3, state: 'near', ...usual(25) }),
		spend('nightly', '@nightly', {
			person_id: 'p-1',
			spent_usd: 25.1,
			state: 'reached',
			...usual(25),
		}),
		spend('scout', '@scout', { person_id: 'p-2', unpriced_runs: 3 }),
	],
	providers: [
		{ provider: 'anthropic', spent_usd: 90, basis: 'reported' },
		{ provider: 'openai', spent_usd: 3.5, basis: 'worked_out' },
	],
	own_sign_in_usd: 12.3,
	requests: [
		{
			id: 'sp-1',
			scope: 'agent',
			subject_id: 'nightly',
			subject_name: '@nightly',
			person_id: 'p-1',
			spent_usd: 25.1,
			limit_usd: 25,
			month: '2026-12',
			session_id: null,
			asked_at: NOW - 5 * MIN,
		},
	],
};

const HOST: MockResponses = {
	...seatResponses(),
	access_status: {
		tier: 't0',
		store: 'ok',
		principal: { principalId: 'p-1', username: 'e2e', isAdmin: false },
		credential: { via: 'operator', deviceId: 'host', tier: 'full' },
		caps: ['files', 'sessions', 'dispatch', 'approve', 'install', 'settings', 'secrets'],
		adminStrength: true,
		publicUrl: null,
		sharingEnabled: false,
		share: null,
	},
	access_devices_list: [],
	access_routing_get: { mode: 'any_approve', deviceId: null, deviceName: null },
	access_pair_pending: [],
	access_members_list: { __error: 'requires_t1: sharing needs a T1 server' },
	access_policy_get: { matrix: { owner: {}, operator: {}, reviewer: {}, guest: {} } },
	access_audit_list: {
		rows: [
			answer(3, 'Claude wants to use Bash'),
			answer(2, 'Claude wants to use Write', { detail: { decision: 'deny' } }),
			answer(1, 'Claude wants to use WebFetch', {
				kind: 'permission.refused',
				actorName: null,
				principalId: null,
				via: 'system',
				detail: { reason: 'not_applied', outcome: 'timed_out' },
			}),
		],
		nextBefore: null,
	},
	claude_permission_rules_read: rules(['Bash(bun test:*)']),
	spending_overview: SPENDING,
	access_agents: { available: false, agents: [] },
	ai_accounts: {
		available: false,
		can_manage: false,
		providers: Object.fromEntries(
			['anthropic', 'openai', 'openrouter'].map((id) => [
				id,
				{ shared: null, me: { default: 'own', may_use_shared: false } },
			])
		),
		people: [],
		agents: [],
	},
	claude_permission_rule_edit: rules(['Bash(bun test:*)', 'Bash(bun run lint:*)']),
	actions_read_files: KEY_FILES,
	os_shortcuts_apply: [],
	project_artifacts_scan: artifactScan([]),
	data_health_db_size: {
		db_path: '/home/e2e/.local/share/app.ikenga/pa.db',
		db_bytes: 18_400_000,
		wal_bytes: 0,
		shm_bytes: 32_768,
	},
	notifications_mute_state: { muted: ['update'], mutable: [] },
	pkg_kernel_status: MOCK_KERNEL_STATUS,
	pkg_preview_manifest: {
		id: 'com.e2e.demo',
		name: 'Demo Pkg',
		permissions: { 'vault.keys': ['RESEND_API_KEY'] },
	},
	secrets_vault_status: {
		available: true,
		keychainBackend: 'e2e',
		error: null,
		mode: 'stronghold',
		writable: true,
		locked: false,
		configured: true,
		idleTimeoutSecs: 0,
		lastActivityUnixMs: null,
	},
	secrets_lock_state: {
		configured: true,
		locked: false,
		idle_timeout_secs: 0,
		last_activity_unix_ms: null,
	},
	secrets_list_keys: ['STRIPE_SECRET_KEY'],
	access_overview: {
		keys: [{ name: 'STRIPE_SECRET_KEY', scope: 'none', scopeId: null }],
		locked: false,
		packages: [],
		unread: [],
		agents: [{ name: 'lead', projects: 1 }],
	},
	access_key_log: { rows: [], nextBefore: null, last: [] },
	secrets_list_keys_scoped: ['STRIPE_SECRET_KEY'],
	secrets_index_names: ['STRIPE_SECRET_KEY'],
	secrets_default_names: [],
	secrets_quarantined: [],
	backup_list: [
		{
			path: '/home/e2e/backups/2026-12-20.ikbak',
			created_at: new Date(NOW - 2 * 86_400_000).toISOString(),
			size_bytes: 4_200_000,
			schema_version: 1,
			has_secrets: false,
			pkg_count: 12,
			path_mode: 'relative',
		},
	],
	detect_agents: [
		agent('claude-code', 'Claude Code', '2.1.0', true),
		agent('codex', 'Codex', '0.40.0', false),
	],
};

function shotPath(testInfo: TestInfo, name: string): string {
	const dir = process.env.SETTINGS_SCREENSHOT_DIR;
	return dir ? path.join(dir, name) : testInfo.outputPath(name);
}

async function boot(
	page: Page,
	responses: MockResponses = {},
	opts: { mode?: 'dark' | 'light'; platform?: 'linux' | 'windows' } = {}
) {
	const mode = opts.mode ?? 'dark';
	const errors: string[] = [];
	page.on('pageerror', (e) => errors.push(e.message));
	await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
		localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi', 'obi']));
	}, mode);
	if (opts.platform === 'windows') {
		await page.addInitScript(() =>
			Object.defineProperty(navigator, 'platform', { get: () => 'Win32' })
		);
	}
	await installTauriMock(page, {
		responses: { ...HOST, ...responses },
		platform: opts.platform,
	});
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await expect(page.getByTestId('needs-you-button')).toBeVisible({ timeout: MIN });
	return errors;
}

async function open(page: Page, address: string) {
	const box = page.getByRole('textbox', { name: 'Address' });
	await box.fill(address);
	await box.press('Enter');
}
const calls = async (page: Page, cmd: string) =>
	(await invokedCommands(page)).filter((c) => c.cmd === cmd).map((c) => c.args);
const nav = (page: Page) => page.getByRole('navigation', { name: 'Settings sections' });
const setting = (page: Page, anchor: string) => page.locator(`[data-setting="${anchor}"]`);

test('nineteen pages in four groups, each with its own page', async ({ page }) => {
	const errors = await boot(page);
	await open(page, '/settings');
	await expect(nav(page).getByRole('heading')).toHaveText([
		'You',
		'Agents',
		'Connections',
		'Ikenga',
	]);
	await expect(nav(page).getByRole('button')).toHaveCount(19);
	for (const section of SETTINGS_SECTIONS) {
		await nav(page).getByRole('button', { name: section.label, exact: true }).click();
		await expect(nav(page).locator('[aria-current="page"]')).toHaveText(section.label);
		await expect(
			page.locator('.settings-page').getByRole('heading', { level: 1, name: section.label })
		).toBeVisible();
		await expect(page.getByText('Something went wrong')).toHaveCount(0);
	}
	expect(errors).toEqual([]);
});

for (const platform of ['linux', 'windows'] as const) {
	test(`every search result leads to a control that is there (${platform})`, async ({ page }) => {
		await boot(page, {}, { platform });
		for (const section of SETTINGS_SECTIONS) {
			for (const meta of section.fields) {
				// A browser's or a server's own settings: search says so instead.
				if (meta.only === 'browser' || meta.only === 'server') continue;
				if (meta.only === 'windows' && platform !== 'windows') continue;
				if (platform === 'windows' && meta.only !== 'windows') continue;
				const anchor = fieldAnchor(meta);
				const route = meta.route ?? settingsRoute(section.id);
				await open(page, `${route}?show=${encodeURIComponent(anchor)}`);
				await expect(setting(page, anchor), `${section.label}: ${meta.label}`).toBeVisible();
			}
		}
	});
}

test('search is worked from the keyboard, and marks what it finds', async ({ page }) => {
	await boot(page);
	await open(page, '/settings/appearance');
	const box = page.getByRole('combobox', { name: 'Search settings' });
	await box.fill('deny block');
	await box.press('Enter');
	await expect(setting(page, 'always-refused')).toHaveAttribute('data-marked', '');
	await expect(box).toHaveValue('');
	// One that isn't on this computer says so, and Enter goes nowhere.
	await box.fill('wsl network');
	await expect(page.getByText('Only on Windows.').first()).toBeVisible();
	await box.press('Escape');
	await expect(setting(page, 'always-refused')).toBeVisible();
});

test('Ctrl+K takes a setting to its control too', async ({ page }) => {
	await boot(page);
	await page.keyboard.press('Control+k');
	await page.keyboard.type('always refused');
	await page.getByRole('option', { name: 'Always refused, Permissions' }).click();
	await expect(setting(page, 'always-refused')).toHaveAttribute('data-marked', '');
});

test('old addresses land on the page that has the setting now', async ({ page }) => {
	await boot(page);
	for (const [old, label] of [
		['data-health', 'Storage and backup'],
		['backup', 'Storage and backup'],
		['integrations', 'Services'],
		['people', 'People'],
		['workspace', 'Layout'],
	]) {
		await open(page, `/settings/${old}`);
		await expect(nav(page).locator('[aria-current="page"]')).toHaveText(label);
	}
});

test('data health opens at its card, from every address it ever had', async ({ page }) => {
	await boot(page);
	for (const old of ['/ngwa/health?section=data', '/settings/data-health']) {
		await open(page, '/settings/appearance');
		await open(page, old);
		await expect(nav(page).locator('[aria-current="page"]')).toHaveText('Storage and backup');
		await expect(setting(page, 'data-health')).toHaveAttribute('data-marked', '');
	}
	// Nothing on the page leads back to itself.
	await expect(page.locator('.settings-page a[href*="section=data"]')).toHaveCount(0);
});

test('permissions: answers from Ikenga, and one rule at a time', async ({ page }) => {
	await boot(page);
	await open(page, '/settings/permissions');
	const toggle = page.getByRole('switch', { name: 'Answer from Ikenga' });
	await expect(toggle).not.toBeChecked();
	await setMockResponse(page, 'settings_get', 'true');
	await toggle.click();
	await expect(toggle).toBeChecked();
	expect(await calls(page, 'settings_set')).toContainEqual({
		key: 'permissions.answer_from_ikenga',
		value: 'true',
	});
	// Whose file each rule is in, in words.
	const never = setting(page, 'never-asks');
	await expect(never.getByText('Bash(bun test:*)', { exact: true })).toBeVisible();
	await expect(never).toContainText('Shared in the repo');
	await expect(never).toContainText('Only you, in every project');
	// Nobody answering is not a refusal.
	await expect(setting(page, 'answers')).toContainText('Nobody answered a request in time');
	await expect(setting(page, 'answers')).toContainText('Didn’t let Claude use Write');
});

test('a settings file that can’t be read is named, and its rules are not shown as none', async ({
	page,
}) => {
	const broken = rules([]);
	Object.assign(broken.files[1], {
		allow: [],
		deny: [],
		problem: { message: 'expected a comma', line: 12, column: 4 },
	});
	await boot(page, { claude_permission_rules_read: broken });
	await open(page, '/settings/permissions');
	const problem = page.getByRole('alert').filter({ hasText: 'expected a comma' }).first();
	await expect(problem).toContainText('12');
});

test('services: set up, key missing or not used, and never the key itself', async ({ page }) => {
	await boot(page, {
		secrets_get: 'sk_live_never_shown',
		secrets_get_scoped: 'sk_live_never_shown',
	});
	await open(page, '/settings/services');
	const services = setting(page, 'services');
	await expect(services.getByText('Resend', { exact: true }).first()).toBeVisible();
	await expect(services.getByText('Key missing').first()).toBeVisible();
	await expect(services.getByRole('button', { name: 'Manage Stripe' })).toBeVisible();
	await expect(services.getByText('Not used').first()).toBeVisible();
	await expect(page.locator('body')).not.toContainText('sk_live_never_shown');
});

test('keys: conflicts first, and a pressed key finds what uses it', async ({ page }) => {
	await boot(page);
	await open(page, '/settings/actions/keys');
	const list = page.locator('.settings-page');
	await expect(list).toContainText('Resume last session');
	await expect(list).toContainText('Run release checks');
	const box = page.getByLabel('Find by name or key');
	await box.focus();
	await page.keyboard.press('Control+Shift+U');
	await expect(list).toContainText('Run release checks');
	// Looked up, not run.
	await expect(nav(page).locator('[aria-current="page"]')).toHaveText('Keys, menus and actions');
});

test('notifications: what is listed is chosen here, in the desktop app too', async ({ page }) => {
	await boot(page, { notifications_mute_kind: { muted: ['update', 'invite'], mutable: [] } });
	await open(page, '/settings/notifications');
	await expect(page.getByRole('switch', { name: 'Updates' })).not.toBeChecked();
	await page.getByRole('switch', { name: 'Invites' }).click();
	await expect.poll(() => calls(page, 'notifications_mute_kind')).toEqual([{ kind: 'invite' }]);
	await expect(page.getByText('Always shown')).toBeVisible();
});

test('a narrow window shows the page, with the list one press away', async ({ page }) => {
	await page.setViewportSize({ width: 1024, height: 768 });
	await boot(page);
	for (const section of SETTINGS_SECTIONS) {
		await open(page, settingsRoute(section.id));
		await expect(page.getByRole('heading', { level: 1, name: section.label })).toBeVisible();
		const spill = await page.locator('.settings-page').evaluate((el) => {
			const wide = [el, ...el.querySelectorAll<HTMLElement>('*')].find((n) => {
				const x = getComputedStyle(n).overflowX;
				return (x === 'auto' || x === 'scroll') && n.scrollWidth > n.clientWidth + 1;
			});
			return wide?.className ?? null;
		});
		expect(spill, `${section.label} scrolls sideways`).toBeNull();
	}
});

for (const mode of ['dark', 'light'] as const) {
	test(`what it looks like (${mode})`, async ({ page }, testInfo) => {
		const errors = await boot(page, {}, { mode });
		for (const section of SETTINGS_SECTIONS) {
			await open(page, settingsRoute(section.id));
			await expect(page.getByRole('heading', { level: 1, name: section.label })).toBeVisible();
			await page.waitForTimeout(400);
			await page.screenshot({ path: shotPath(testInfo, `${section.id}-${mode}.png`) });
		}
		expect(errors).toEqual([]);
	});
}

for (const mode of ['dark', 'light'] as const) {
	test(`Claude Code starts as set: terminals ask, and skipping is confirmed (${mode})`, async ({
		page,
	}, info) => {
		const file = (asks: boolean) => ({
			effective: {
				engines: { claudeTerminalsAsk: asks, claudeConversationMode: 'default' },
				workspace: { onboarding: { version: 4, completedAt: 1 } },
			},
			personal: {},
			projectId: null,
			overrides: [],
		});
		await boot(
			page,
			{ settings_read_file: file(false), settings_write_field: file(true) },
			{ mode }
		);
		await open(page, '/settings/engines');
		const terminals = page.getByRole('button', { name: /^Claude terminals:/ });
		await expect(terminals).toHaveText('Skip all permissions', { timeout: MIN });

		// The app may save other settings meanwhile.
		const written = async (field: string) =>
			(await calls(page, 'settings_write_field')).filter((a) => JSON.stringify(a).includes(field));

		await terminals.click();
		// A script's click does nothing: it is a person's to say.
		await page.evaluate(() => {
			for (const el of document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')) {
				if (el.textContent?.startsWith('Plan only')) el.click();
			}
		});
		expect(await written('claudeTerminal')).toEqual([]);
		await setMockResponse(page, 'settings_read_file', file(true));
		await page.getByRole('menuitemradio', { name: /^As Claude is set up/ }).click();
		await expect(terminals).toHaveText('As Claude is set up');
		expect(await written('claudeTerminal')).toHaveLength(2);
		await page.screenshot({ path: shotPath(info, `claude-start-${mode}.png`) });

		// Skipping everything takes a yes to what it means.
		await page.getByRole('button', { name: /^New conversations:/ }).click();
		await page.getByRole('menuitemradio', { name: /^Skip all permissions/ }).click();
		const sure = page.getByRole('dialog', { name: 'Skip all permissions in new conversations?' });
		await expect(sure).toBeVisible();
		expect(await written('claudeConversationMode')).toEqual([]);
		await page.screenshot({ path: shotPath(info, `claude-start-sure-${mode}.png`) });
		await sure.getByRole('button', { name: 'Skip all permissions' }).click();
		expect(await written('claudeConversationMode')).toHaveLength(1);
	});
}

/** A backup of another person's computer, with everything a backup can bring. */
const RESTORE = {
	manifest: {
		format_version: 3,
		schema_version: 7,
		created_at: new Date(NOW - 2 * 86_400_000).toISOString(),
		hostname: 'studio-pc',
		username: 'ada',
		path_mode: 'tokenized',
		home_dir: 'C:\\Users\\Ada',
		has_secrets: false,
		pkg_count: 2,
		path_warnings: [
			{ table: 'projects', column: 'root_path', value: 'D:\\Work\\shop', reason: 'outside $HOME' },
		],
	},
	size_bytes: 4_200_000,
	schema_action: { kind: 'match' },
	pkgs: [
		{ id: 'com.example.mail', version: '1.2.0', enabled: true },
		{ id: 'com.example.notes', version: '0.4.1', enabled: true },
	],
	to_home: '/home/e2e',
	other_home: true,
	settings: {
		source: 'file',
		changes: [
			{ field: 'appearance.mode', from: 'dark', to: 'light' },
			{ field: 'engines.claudeTerminalsAsk', from: true, to: false },
			{
				field: 'engines.customShellProfiles',
				from: [],
				to: [{ id: 'nu', label: 'Nushell', cmd: ['nu', '--login'] }],
			},
			{ field: 'workspace.userName', from: '', to: 'Ada' },
		],
		kept: [{ field: 'engines.agentEnvironment', what: 'Ubuntu-24.04' }],
		problem: null,
	},
	actions: null,
	allows: [{ kind: 'answers' }, { kind: 'package', id: 'com.example.mail' }],
};

for (const [name, mode, width] of [
	['dark', 'dark', 1280],
	['light-narrow', 'light', 480],
] as const) {
	test(`a restore says what it changes before it changes it (${name})`, async ({
		page,
	}, testInfo) => {
		await page.setViewportSize({ width, height: 800 });
		const errors = await boot(page, { backup_import: RESTORE }, { mode });
		await open(page, '/settings/storage');
		await page.getByRole('button', { name: 'Restore…' }).click();
		const box = page.getByRole('dialog', { name: 'Restore from a backup' });
		await box.getByRole('button', { name: /Use the backup of/ }).click();
		await expect(box.getByText('Ikenga is less careful with these')).toBeVisible();
		expect(await calls(page, 'backup_import')).toEqual([
			expect.objectContaining({ dryRun: true, moveHome: true }),
		]);
		await page.screenshot({ path: shotPath(testInfo, `restore-comes-back-${name}.png`) });
		// Nothing runs over the side, and the last of it can be reached.
		const pane = box.locator('[data-state="backup-restore-comes-back"]');
		expect(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
		await box.getByText(/What these packages may do/).scrollIntoViewIfNeeded();
		await expect(box.getByText(/What these packages may do/)).toBeInViewport();

		await box.getByRole('switch', { name: 'Bring back the settings' }).press('Space');
		await box.getByRole('button', { name: 'Continue' }).click();
		await expect(box.getByText('Your settings', { exact: true })).toBeVisible();
		await page.screenshot({ path: shotPath(testInfo, `restore-replaces-${name}.png`) });
		await setMockResponse(page, 'backup_import', {
			staged_at: '',
			requires_restart: true,
			secrets_staged: false,
			settings_restored: false,
			settings_aside: null,
			safety_copy: '/home/e2e/backups/before-restore-2026-12-22-101500.ikbak',
		});
		// It can turn asking off, so it is a person's to press: a script's click does nothing.
		const looks = (await calls(page, 'backup_import')).length;
		await box
			.getByRole('button', { name: 'Restore and replace' })
			.evaluate((el) => (el as HTMLElement).click());
		expect(await calls(page, 'backup_import')).toHaveLength(looks);
		await box.getByRole('button', { name: 'Restore and replace' }).click();
		await expect(box.getByRole('button', { name: 'Restart to finish' })).toBeVisible();
		await page.screenshot({ path: shotPath(testInfo, `restore-done-${name}.png`) });
		expect((await calls(page, 'backup_import')).at(-1)).toMatchObject({
			dryRun: false,
			moveHome: true,
			restoreSettings: false,
		});
		expect(errors).toEqual([]);
	});
}

const KEY = { when: null, platform: null, everywhere: false };
const SHORTCUTS = {
	keys: [
		{
			...KEY,
			key: 'mod+shift+b',
			command: 'terminal.copy',
			name: null,
			removes: false,
			instead_of: null,
		},
		{
			...KEY,
			key: 'mod+shift+h',
			command: 'handbook',
			name: 'Open the handbook',
			removes: false,
			instead_of: 'My notes',
		},
	],
	opens: [
		{
			id: 'handbook',
			name: 'Open the handbook',
			run: { kind: 'open', url: 'https://example.com/handbook' },
			keys: [],
			menus: [],
			before: null,
			only_key: false,
			elsewhere: false,
			unknown: {},
		},
	],
	menus: ['files'],
	commands: [],
	loose: [],
	too_long: [],
	problems: [],
	seen: 'a',
};
const DEPLOY = {
	id: 'deploy',
	name: 'Deploy the shop',
	run: { kind: 'shell', command: 'bun run build && ./deploy.sh --prod', confirm: true },
	keys: [{ ...KEY, key: 'mod+shift+d' }],
	menus: ['files'],
	before: null,
	only_key: false,
	elsewhere: false,
	unknown: {},
};
const VARIANTS = {
	'with-command': { ...SHORTCUTS, commands: [DEPLOY] },
	'without-command': SHORTCUTS,
	'other-computer': {
		...SHORTCUTS,
		commands: [
			{
				...DEPLOY,
				run: {
					kind: 'shell',
					command: `C:\\Users\\Ada\\bin\\sync.exe --all${' '.repeat(240)}& del /q C:\\Users\\Ada\\*`,
					cwd: '/home/e2e/work',
				},
				before: { name: 'Deploy', run: { kind: 'shell', command: 'make deploy', confirm: true } },
				elsewhere: true,
			},
		],
		loose: [{ id: 'release', keys: [{ ...KEY, key: 'mod+shift+r' }], menus: [], taken: false }],
	},
};

for (const mode of ['dark', 'light'] as const) {
	for (const [name, actions] of Object.entries(VARIANTS)) {
		test(`a restore shows someone’s own actions whole and leaves them out (${name}, ${mode})`, async ({
			page,
		}, testInfo) => {
			await page.setViewportSize({ width: mode === 'dark' ? 1280 : 480, height: 1000 });
			const errors = await boot(
				page,
				{ backup_import: { ...RESTORE, settings: null, allows: [], actions } },
				{ mode }
			);
			await open(page, '/settings/storage');
			await page.getByRole('button', { name: 'Restore…' }).click();
			const box = page.getByRole('dialog', { name: 'Restore from a backup' });
			await box.getByRole('button', { name: /Use the backup of/ }).click();
			await expect(box.getByRole('switch', { name: 'Bring back your shortcuts' })).toBeChecked();
			const commands = box.getByRole('switch', { name: 'Bring back actions that run something' });
			const pane = box.locator('[data-state="backup-restore-comes-back"]');
			expect(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
			if (name === 'without-command') {
				await expect(commands).toHaveCount(0);
			} else {
				await expect(commands).not.toBeChecked();
				await commands.scrollIntoViewIfNeeded();
				await box.locator('[data-action="deploy"]').scrollIntoViewIfNeeded();
			}
			if (name === 'other-computer') {
				await expect(box.getByText('240 spaces')).toBeInViewport();
				await expect(box.getByText('Names a folder of another computer.')).toBeVisible();
			}
			await page.screenshot({ path: shotPath(testInfo, `restore-actions-${name}-${mode}.png`) });
			await box.getByRole('button', { name: 'Continue' }).click();
			await page.screenshot({
				path: shotPath(testInfo, `restore-actions-replaces-${name}-${mode}.png`),
			});
			await box.getByRole('button', { name: 'Restore and replace' }).click();
			await expect
				.poll(async () => (await calls(page, 'backup_import')).at(-1))
				.toMatchObject({
					dryRun: false,
					restoreShortcuts: true,
					restoreCommands: false,
					seen: 'a',
				});
			expect(errors).toEqual([]);
		});
	}
}

test('making a backup says that a password in one’s own command can be read', async ({
	page,
}, testInfo) => {
	const own = (actions: unknown[]) => {
		const { personal } = KEY_FILES;
		const document = { ...personal.actions.document, actions };
		return { ...KEY_FILES, personal: { ...personal, actions: { ...personal.actions, document } } };
	};
	await boot(page, {
		'plugin:dialog|save': '/home/e2e/x.ikbak',
		actions_read_files: KEY_FILES,
	});
	await open(page, '/settings/storage');
	await page.getByRole('button', { name: 'Back up now' }).click();
	const box = page.getByRole('dialog', { name: 'Back up now' });
	await expect(box.getByText(/a password in one of their commands can be read/)).toBeVisible();
	await page.screenshot({ path: shotPath(testInfo, 'backup-own-actions.png') });
	await box.getByRole('button', { name: 'Cancel' }).click();
	await setMockResponse(page, 'actions_read_files', own([]));
	await page.getByRole('button', { name: 'Back up now' }).click();
	await expect(box.getByText('Include secrets')).toBeVisible();
	await expect(box.getByText(/a password in one of their commands/)).toHaveCount(0);
});

test('spending: a limit is changed in place, and a request answered with an amount', async ({
	page,
}, testInfo) => {
	const errors = await boot(page, { spending_set_limit: null, spending_answer: null });
	await open(page, '/settings/spending');
	const line = page.locator('[data-spend-line="agent:lead"]');
	await expect(line).toContainText('Near the limit');
	await page.screenshot({ path: shotPath(testInfo, 'spending-desktop.png') });

	await line.getByRole('button', { name: 'Change the limit for @lead' }).press('Enter');
	await line.getByText('Own amount').click();
	await line.getByLabel('Dollars a month').fill('40');
	// Only the settings scroll: a hidden radio button outside that part would
	// drag the whole pane up when it takes focus.
	const dragged = await line.evaluate((el) => {
		const moved: string[] = [];
		for (let up = el.parentElement; up; up = up.parentElement) {
			const scrolls = /auto|scroll/.test(getComputedStyle(up).overflowY);
			if (!scrolls && up.scrollTop > 0) moved.push(up.className);
		}
		return moved;
	});
	expect(dragged).toEqual([]);
	await page.screenshot({ path: shotPath(testInfo, 'spending-limit-desktop.png') });
	await line.getByLabel('Dollars a month').press('Enter');
	await expect(line.getByLabel('Dollars a month')).toHaveCount(0);
	expect(await calls(page, 'spending_set_limit')).toEqual([
		{ scope: 'agent', subject_id: 'lead', limit: { kind: 'amount', usd: 40 } },
	]);

	const request = page.locator('[data-spend-request="sp-1"]');
	await request.getByLabel('More this month, in dollars').fill('12.50');
	await request.getByRole('button', { name: 'Allow $12.50 more this month' }).click();
	await expect(request).toContainText('Allowed $12.50 more this month');
	await page.getByRole('heading', { name: 'How far to trust this' }).scrollIntoViewIfNeeded();
	await page.screenshot({ path: shotPath(testInfo, 'spending-end-desktop.png') });
	expect(await calls(page, 'spending_answer')).toEqual([
		{ request_id: 'sp-1', decision: { kind: 'allow', extra_usd: 12.5 } },
	]);
	expect(errors).toEqual([]);
});

test('spending: nothing runs off the side at phone width', async ({ page }, testInfo) => {
	await boot(page);
	await open(page, '/settings/spending');
	await expect(page.locator('[data-spending="ready"]')).toBeVisible();
	await page.setViewportSize({ width: 390, height: 844 });
	const line = page.locator('[data-spend-line="agent:nightly"]');
	await expect(line).toContainText('Limit reached');
	await page.screenshot({ path: shotPath(testInfo, 'spending-phone.png') });
	await line.scrollIntoViewIfNeeded();
	await page.screenshot({ path: shotPath(testInfo, 'spending-phone-lines.png') });
	await line.getByRole('button', { name: 'Change the limit for @nightly' }).press('Enter');
	await line.getByText('Own amount').click();
	await page.screenshot({ path: shotPath(testInfo, 'spending-phone-limit.png') });
	const wide = await page
		.locator('[data-spending]')
		.evaluate((el) => el.scrollWidth - el.clientWidth);
	expect(wide).toBeLessThanOrEqual(0);
});

/** Made-up names: keys in three places, packages that ask in every way. */
const KEYS = {
	github: { name: 'GITHUB_TOKEN', scope: 'workspace', scopeId: null },
	resend: { name: 'RESEND_API_KEY', scope: 'workspace', scopeId: null },
	resendMail: { name: 'RESEND_API_KEY', scope: 'package', scopeId: 'com.e2e.mail' },
	router: { name: 'OPENROUTER_API_KEY', scope: 'workspace', scopeId: null },
};
const keyEntry = (
	seq: number,
	minutes: number,
	target: string,
	detail: object,
	kind = 'key.used'
) => ({
	seq,
	atMs: NOW - minutes * 60_000,
	kind,
	category: 'access',
	via: 'operator',
	target,
	detail: { scope: 'workspace', ...detail },
});
const ACCESS = {
	access_overview: {
		keys: Object.values(KEYS),
		locked: false,
		packages: [
			{
				id: 'com.e2e.mail',
				name: 'Mail',
				projectId: null,
				asks: [{ key: 'RESEND_API_KEY', way: 'call', state: 'can', from: KEYS.resendMail }],
				mentions: [],
			},
			{
				id: 'com.e2e.pay',
				name: 'Payments',
				projectId: null,
				asks: [{ key: 'STRIPE_SECRET_KEY', way: 'page', state: 'missing', from: null }],
				mentions: [],
			},
			{
				id: 'com.e2e.board',
				name: 'Issue board',
				projectId: null,
				asks: [{ key: 'GITHUB_TOKEN', way: 'start', state: 'untrusted', from: null }],
				mentions: [],
			},
			{ id: 'com.e2e.clock', name: 'Clock', projectId: null, asks: [], mentions: [] },
		],
		unread: [],
		agents: [
			{ name: 'lead', projects: 2 },
			{ name: 'nightly', projects: 1 },
		],
	},
	access_agents: { available: false, agents: [] },
	access_key_log: {
		rows: [
			keyEntry(9, 5, 'RESEND_API_KEY', {
				scope: 'package',
				scopeId: 'com.e2e.mail',
				how: 'call',
				package: 'com.e2e.mail',
				site: 'api.example.com',
			}),
			keyEntry(8, 90, 'GITHUB_TOKEN', { how: 'program' }),
			keyEntry(7, 60 * 26, 'OPENROUTER_API_KEY', { by: 'person' }, 'key.saved'),
		],
		nextBefore: null,
		last: [
			{
				key: 'RESEND_API_KEY',
				scope: 'package',
				scopeId: 'com.e2e.mail',
				package: 'com.e2e.mail',
				atMs: NOW - 5 * 60_000,
			},
			{
				key: 'GITHUB_TOKEN',
				scope: 'workspace',
				scopeId: null,
				package: null,
				atMs: NOW - 90 * 60_000,
			},
		],
	},
} as MockResponses;

test('access: a square says why, and Escape goes back to it', async ({ page }, testInfo) => {
	const errors = await boot(page, ACCESS);
	await open(page, '/settings/access');
	const grid = page.getByRole('grid', { name: 'Who can use what' });
	await expect(grid).toBeVisible();
	await page.screenshot({ path: shotPath(testInfo, 'access-desktop.png') });

	const first = grid.getByRole('button', { name: /^You, GitHub/ });
	await first.focus();
	await page.keyboard.press('ArrowDown');
	await expect(grid.getByRole('button', { name: /^@lead, GitHub/ })).toBeFocused();
	await page.screenshot({ path: shotPath(testInfo, 'access-grid-desktop.png') });

	const square = grid.getByRole('button', { name: 'Mail, Resend: Can use' });
	await square.focus();
	await page.keyboard.press('Enter');
	const panel = page.getByRole('dialog', { name: 'Mail and Resend' });
	await expect(panel).toContainText('Last used by this package');
	await page.screenshot({ path: shotPath(testInfo, 'access-panel-desktop.png') });
	await page.keyboard.press('Escape');
	await expect(panel).toHaveCount(0);
	await expect(square).toBeFocused();

	const log = setting(page, 'access-log');
	await log.scrollIntoViewIfNeeded();
	await expect(log).toContainText('Added RESEND_API_KEY to a request to api.example.com');
	await page.screenshot({ path: shotPath(testInfo, 'access-log-desktop.png') });
	expect(errors).toEqual([]);
});

test('access: at phone width it is a list by service, and nothing runs off the side', async ({
	page,
}, testInfo) => {
	await boot(page, ACCESS);
	await open(page, '/settings/access');
	await expect(page.getByRole('grid', { name: 'Who can use what' })).toBeVisible();
	await page.setViewportSize({ width: 390, height: 844 });
	const list = page.getByTestId('access-by-service');
	await expect(list).toBeVisible();
	await expect(page.getByRole('grid', { name: 'Who can use what' })).toHaveCount(0);
	await page.screenshot({ path: shotPath(testInfo, 'access-phone.png') });
	await setting(page, 'access-grid').scrollIntoViewIfNeeded();
	await list.getByRole('region', { name: 'Stripe' }).scrollIntoViewIfNeeded();
	await page.screenshot({ path: shotPath(testInfo, 'access-phone-list.png') });
	for (const anchor of ['access-services', 'access-grid', 'access-log']) {
		const wide = await setting(page, anchor).evaluate((el) => el.scrollWidth - el.clientWidth);
		expect(wide, anchor).toBeLessThanOrEqual(0);
	}
	await list.getByRole('button', { name: /Payments/ }).click();
	const panel = page.getByRole('dialog', { name: 'Payments and Stripe' });
	await expect(panel).toContainText('No key is saved where Ikenga looks for it.');
	await page.screenshot({ path: shotPath(testInfo, 'access-phone-panel.png') });
});

test('access: a service and an agent each have a page of their own', async ({ page }, testInfo) => {
	const errors = await boot(page, ACCESS);
	await open(page, '/settings/access');
	await page.getByRole('link', { name: 'Open GitHub' }).click();
	await expect(page.locator('[data-access-service="github"]')).toContainText('GitHub');
	const grid = page.getByRole('grid', { name: 'Who can use what' });
	await expect(grid.getByRole('button', { name: /^You, GitHub/ })).toBeVisible();
	await expect(grid.getByRole('button', { name: /Resend/ })).toHaveCount(0);
	await expect(page.getByText('RESEND_API_KEY')).toHaveCount(0);
	await page.screenshot({ path: shotPath(testInfo, 'access-service-desktop.png') });
	await page.getByRole('link', { name: 'All of Access' }).click();

	const agents = setting(page, 'access-agents');
	await agents.scrollIntoViewIfNeeded();
	await page.screenshot({ path: shotPath(testInfo, 'access-agents-desktop.png') });
	await agents.getByRole('link', { name: 'Open @nightly' }).click();
	const agent = page.locator('[data-agent="ready"]');
	await expect(agent).toContainText('It runs as you');
	await expect(agent.getByRole('button', { name: 'Stop all access' })).toHaveCount(0);
	await page.screenshot({ path: shotPath(testInfo, 'access-agent-desktop.png') });
	expect(errors).toEqual([]);
});
