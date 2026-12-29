// Where conversations live (docs/chat/spec.md §9.3, §9.4), in the desktop
// frame and on a paired phone, against a mocked host. What a conversation
// looks like inside is not checked here.

import { expect, type Page, test } from '@playwright/test';

import { installRemoteMock } from './fixtures/remote-mock';
import { installTauriMock } from './fixtures/tauri-mock';

const NOW = Date.now();
const SHOTS = process.env.IKENGA_E2E_SHOTS;

const session = (id: string, over: Record<string, unknown>) => ({
	id,
	engine_id: 'claude-code',
	title: id,
	cwd: '/w/shop',
	project_id: 'shop',
	model: null,
	mode: 'default',
	state: 'idle',
	error: null,
	started_at: null,
	last_seen_at: new Date(NOW - 4 * 60_000).toISOString(),
	archived_at: null,
	...over,
});
const SESSIONS = [
	session('s1', { title: 'Fix login redirect', state: 'needs_you' }),
	session('s2', { title: 'Weekly report', state: 'needs_you', project_id: 'reports' }),
	session('s3', { title: 'Tidy the invoice exporter', state: 'running' }),
	session('s4', {
		title: 'Nightly import',
		state: 'failed',
		engine_id: 'codex',
		error: 'usage limit reached',
		project_id: 'reports',
	}),
	session('s5', { title: 'Rename the seats table', engine_id: 'opencode' }),
	session('s6', { title: 'Slow search on large projects', state: 'in_terminal' }),
];
const project = (id: string, name: string) => ({
	id,
	display_name: name,
	root_path: `/w/${id}`,
	icon: null,
	color: null,
	description: null,
	position: 0,
	is_default: false,
	created_at: 0,
	archived_at: null,
});
const PROJECTS = [project('shop', 'web-app'), project('reports', 'reports')];
const settings = (on: boolean) => ({ effective: { workspace: { conversations: on } } });

const note = (id: number, over: Record<string, unknown>) => ({
	id,
	kind: 'permission',
	title: 'Claude wants to use Bash',
	body: null,
	source: 'conversation',
	dedupeKey: `k${id}`,
	count: 1,
	createdAt: NOW - 60_000 * id,
	updatedAt: NOW - 60_000,
	readAt: null,
	resolvedAt: null,
	can_decide: true,
	waiting_on: null,
	...over,
});
const COMMAND = 'git push --set-upstream origin fix/login-redirect && gh pr create --base main';
const ASKS = [
	note(3, {
		body: 'git push … · Fix login redirect · shop',
		action: {
			kind: 'permission.decide',
			via: 'session',
			requestId: 'r1',
			sessionId: 's1',
			expiresAtMs: NOW + 3_600_000,
		},
	}),
	note(2, {
		title: 'Claude has a question',
		body: 'Which date range should the report cover? · Weekly report · reports',
		action: { kind: 'open.session', requestId: 'q', sessionId: 's2', expiresAtMs: NOW + 3_600_000 },
	}),
];

async function phone(page: Page, on = true) {
	await page.setViewportSize({ width: 390, height: 844 });
	return installRemoteMock(page, {
		tier: 't0',
		responses: {
			access_status: {
				tier: 't0',
				store: 'ok',
				principal: { principalId: 'p', username: 'ada', isAdmin: false },
				credential: { via: 'device', deviceId: 'd', tier: 'approve' },
				caps: ['files', 'sessions', 'dispatch', 'approve'],
				adminStrength: false,
				publicUrl: null,
				sharingEnabled: false,
				share: null,
			},
			settings_read_file: settings(on),
			session_list: SESSIONS,
			session_events: {
				cwd: '/w/shop',
				epoch: 'e',
				events: [
					{
						seq: 1,
						event: {
							sessionUpdate: 'tool_call',
							toolCallId: 't',
							kind: 'execute',
							rawInput: { command: COMMAND, description: 'Push the fix and open a pull request' },
						},
					},
					{
						seq: 2,
						event: { type: 'ask_opened', request_id: 'r1', tool: 'Bash', tool_call_id: 't' },
					},
				],
			},
			notifications_list: ASKS,
			pty_terminal_list: [
				{
					terminal_id: 't1',
					pty_id: 'p1',
					label: 'dev server',
					title: '',
					argv: ['bash'],
					status: 'running',
				},
			],
			chi_list: [
				{
					run_id: 'r7',
					engine_id: 'codex',
					status: 'done',
					brief: 'Dependency check',
					cwd: '/w/shop',
					owner: 'cli',
				},
			],
			project_list: PROJECTS,
			project_artifacts_walk: [
				{
					path: '/w/shop/redirect-flow.html',
					name: 'Redirect flow, before and after',
					modified_at: NOW,
				},
			],
			pa_actions_list: [{ id: 'd1', status: 'awaiting' }],
		},
	});
}

/** Every control is big enough for a finger and inside the screen. */
async function expectFits(page: Page) {
	const wrong = await page
		.locator('[data-state="remote-client"] :is(button, input, select)')
		.evaluateAll((els) =>
			els
				.map((el) => {
					const r = (el.closest('label, .rounded-md') ?? el).getBoundingClientRect();
					return {
						what: el.textContent || el.ariaLabel || el.tagName,
						w: r.width,
						h: r.height,
						right: r.right,
					};
				})
				.filter((r) => r.w > 0 && (r.h < 44 || r.w < 44 || r.right > window.innerWidth))
				.map((r) => `${r.what}: ${r.w}×${r.h}, right ${r.right}`)
		);
	expect(wrong).toEqual([]);
}

async function shot(page: Page, name: string) {
	if (SHOTS) await page.screenshot({ path: `${SHOTS}/conversations-${name}.png` });
}

for (const mode of ['dark', 'light'] as const) {
	test(`phone: three tabs, and the open conversation in the address (${mode})`, async ({
		page,
	}) => {
		const errors: string[] = [];
		page.on('pageerror', (e) => errors.push(e.message));
		await page.emulateMedia({ colorScheme: mode });
		await page.addInitScript((m) => {
			localStorage.setItem(
				'ikenga.theme',
				JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
			);
		}, mode);
		await phone(page);
		await page.goto('/', { waitUntil: 'domcontentloaded' });

		await expect(page.getByRole('tab', { name: /Needs you/ })).toContainText('4', {
			timeout: 60_000,
		});
		await expect(page.getByText('Which date range should the report cover?')).toBeVisible();
		await expectFits(page);
		await shot(page, `needs-${mode}`);

		await page.getByRole('tab', { name: 'Projects' }).click();
		await expect(page.getByText('Redirect flow, before and after').first()).toBeVisible();
		await expectFits(page);
		await shot(page, `projects-${mode}`);

		await page.getByRole('button', { name: 'More', exact: true }).click();
		await expect(page.getByRole('button', { name: 'Forget this device' })).toBeVisible();
		await expectFits(page);
		await shot(page, `more-${mode}`);
		await page.goBack();

		await page.getByRole('tab', { name: 'Chats' }).click();
		await expect(page.getByRole('region', { name: 'Terminals and runs' })).toContainText(
			'dev server'
		);
		await expectFits(page);
		await shot(page, `chats-${mode}`);
		await page.getByRole('button', { name: /Fix login redirect/ }).click();
		await expect(page).toHaveURL(/\/remote\?session=s1$/);
		await page.reload({ waitUntil: 'domcontentloaded' });
		await expect(page).toHaveURL(/\/remote\?session=s1$/);
		await page.goBack();
		await expect(page.getByRole('tab', { name: 'Chats' })).toHaveAttribute('aria-selected', 'true');
		expect(errors).toEqual([]);
	});
}

test('phone: a tap on an approval opens its conversation', async ({ page }) => {
	await phone(page);
	await page.goto('/?push=permission&ref=n:3', { waitUntil: 'domcontentloaded' });
	await expect(page).toHaveURL(/\/remote\?session=s1$/, { timeout: 60_000 });
});

test('inbox: A and D answer the card that has focus, and only it', async ({ page }) => {
	const mock = await phone(page);
	const terminal = (id: number, target: string) =>
		note(id, {
			source: 'iyke.hooks',
			body: `${target} · terminal t1 · shop`,
			action: {
				kind: 'permission.decide',
				via: 'hooks',
				requestId: `h${id}`,
				terminalId: 't1',
				tool: 'Bash',
				target,
			},
		});
	mock.respond('notifications_list', [...ASKS, terminal(5, 'bun test'), terminal(6, 'rm -r dist')]);
	await page.goto('/remote', { waitUntil: 'domcontentloaded' });
	const cards = page.getByRole('region', { name: /wants to run a command/ });
	await expect(cards).toHaveCount(3, { timeout: 60_000 });
	const decided = () =>
		mock.calls
			.filter((c) => c.cmd === 'permission_decide')
			.map((c) => c.args as Record<string, unknown>);

	// Nothing has focus: the letters do nothing.
	await page.keyboard.press('a');
	expect(decided()).toEqual([]);
	await cards.filter({ hasText: 'bun test' }).focus();
	await page.keyboard.press('a');
	await expect.poll(decided).toEqual([{ notificationId: 5, decision: 'allow_once' }]);
	await cards.filter({ hasText: 'rm -r dist' }).focus();
	await page.keyboard.press('d');
	await expect.poll(decided).toHaveLength(2);
	expect(decided()[1]).toEqual({ notificationId: 6, decision: 'deny' });
});

test('phone: a request to spend more is answered by an amount, and fits', async ({
	page,
}, testInfo) => {
	const mock = await phone(page);
	const spend = note(7, {
		kind: 'system',
		title: '@nightly reached the spending limit',
		body: '$25.10 of $25.00 spent this month. New turns wait until you answer.',
		source: 'spending',
		action: { kind: 'spending.decide', requestId: 'sp-1', limitUsd: 25 },
	});
	mock.respond('notifications_list', {
		__byArg: { key: 'needsYou', values: { true: [spend] }, fallback: [] },
	});
	await page.goto('/remote', { waitUntil: 'domcontentloaded' });
	const allow = page.getByRole('button', { name: 'Allow $5 more this month' });
	await expect(allow).toBeVisible({ timeout: 60_000 });
	await expect(page.getByText('@nightly reached the spending limit')).toHaveCount(1);
	await page.screenshot({ path: testInfo.outputPath('spending-request-phone.png') });
	const wide = await page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth
	);
	expect(wide).toBeLessThanOrEqual(0);
	await allow.click();
	await expect
		.poll(() => mock.calls.filter((c) => c.cmd === 'spending_answer').map((c) => c.args))
		.toEqual([{ request_id: 'sp-1', decision: { kind: 'allow', extra_usd: 5 } }]);
});

test('phone: a new conversation with OpenCode, and one of its many models', async ({ page }) => {
	const host = await phone(page);
	const agent = (id: string) => ({ id, display: id, authed: true, unavailable: null });
	host.respond('detect_agents', [agent('claude-code'), agent('opencode')]);
	host.respond('settings_read_file', {
		...settings(true),
		personal: { workspace: { conversations: true } },
	});
	const models = Array.from({ length: 60 }, (_, i) => `openrouter/lab/model-${i}`);
	host.respond('session_models', ['acme/large', ...models]);
	await page.goto('/remote?view=chats', { waitUntil: 'domcontentloaded' });
	await page.getByRole('tab', { name: 'Chats' }).click({ timeout: 60_000 });
	await page.getByRole('button', { name: /New/ }).first().click();
	await page.getByLabel('Project').selectOption({ label: 'web-app' });
	await page.getByLabel('Engine').selectOption({ label: 'OpenCode' });
	// The sheets cover their own button: the tap must not choose from them.
	await page.getByRole('button', { name: 'Attach files' }).click();
	await expect(page.getByRole('menuitem', { name: 'Take a photo' })).toBeVisible();
	await page.keyboard.press('Escape');
	await page.getByRole('button', { name: /Default model/ }).click();
	const last = page.getByRole('menuitemradio', { name: 'lab/model-59' });
	await expect(last).toBeAttached();
	await expect(page.getByRole('menuitemradio', { name: /Plan only/ })).toBeInViewport();
	await shot(page, 'opencode-models');
	await last.scrollIntoViewIfNeeded();
	await last.click();
	await expect(
		page.getByRole('button', { name: 'Model lab/model-59, mode Ask first' })
	).toBeVisible();
	await expectFits(page);
	await shot(page, 'opencode-new');
	const asked = host.calls.filter((c) => c.cmd === 'session_models');
	expect(asked.map((c) => c.args)).toEqual([{ engineId: 'opencode', cwd: '/w/shop' }]);
});

test('phone: the single screen while conversations are off', async ({ page }) => {
	const mock = await phone(page, false);
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await expect(page.getByRole('region', { name: 'Permission inbox' })).toBeVisible({
		timeout: 60_000,
	});
	await expect(page.getByRole('tab')).toHaveCount(0);
	expect(mock.calls.some((c) => c.cmd === 'session_list')).toBe(false);
});

const desktop = (on: boolean) => ({
	responses: {
		settings_read_file: settings(on),
		session_list: SESSIONS,
		project_list: PROJECTS,
		project_get_active: PROJECTS[0],
	},
});

test('desktop: Explorer, the tab, the palette and a restart', async ({ page }) => {
	await installTauriMock(page, desktop(true));
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	const explorer = page.getByRole('navigation', { name: 'Explorer sidebar' });
	await explorer.getByRole('button', { name: /Fix login redirect/ }).click({ timeout: 60_000 });
	const tab = page.getByRole('tab', { name: /Fix login redirect/ });
	await expect(tab).toBeVisible();
	await expect(tab.getByRole('img', { name: 'Claude' })).toBeVisible();
	await shot(page, 'desktop');

	await explorer.getByTitle('New session: a conversation or a terminal').click();
	await expect(page.getByRole('radio', { name: 'Conversation' })).toBeChecked();
	await page.getByRole('radio', { name: 'Terminal' }).click();
	await expect(page.getByRole('button', { name: 'Open terminal' })).toBeVisible();
	await shot(page, 'desktop-new');

	await page.getByRole('main').getByRole('button', { name: 'New tab' }).click();
	await expect(page.getByText('New conversation')).toBeVisible();
	await shot(page, 'desktop-new-tab');
});

test('desktop: a rename reaches the tab at once, and files open where they can be read', async ({
	page,
}) => {
	// A browser on a server: it follows the conversation over a socket.
	await installRemoteMock(page, { tier: 't0', responses: desktop(true).responses });
	const file = (name: string, over: object) => ({
		path: `/w/shop/${name}`,
		name,
		mime: 'text/plain',
		size: 12,
		...over,
	});
	const events = [
		{ type: 'turn_started', turn_id: 't1' },
		{
			type: 'user_message',
			turn_id: 't1',
			client_id: 'c',
			content: [
				{ type: 'text', text: 'Look at this' },
				{ type: 'attachment', id: 'a1', ...file('attached.txt', {}) },
			],
		},
		{ type: 'file', tool_call_id: 'x', ...file('made.txt', {}) },
	];
	await page.routeWebSocket(/\/ws\/chat\//, (ws) =>
		ws.onMessage((m) => {
			if (!String(m).includes('attach')) return;
			ws.send(
				JSON.stringify({
					type: 'hello',
					epoch: 'e',
					first_seq: 1,
					last_seq: events.length,
					after_seq: 0,
					turn_started_at: null,
					controller: 'conversation',
					session: SESSIONS[0],
					capabilities: { modes: ['default'], images: true },
					can: { send: true, set_mode: true, reason: null },
				})
			);
			events.forEach((event, i) =>
				ws.send(JSON.stringify({ type: 'event', seq: i + 1, time: NOW, event }))
			);
		})
	);
	await page.goto('/?token=x', { waitUntil: 'domcontentloaded' });
	const explorer = page.getByRole('navigation', { name: 'Explorer sidebar' });
	await explorer.getByRole('button', { name: /Fix login redirect/ }).click({ timeout: 60_000 });

	const main = page.getByRole('main');
	await main.getByRole('button', { name: 'Conversation actions' }).click();
	await page.getByRole('menuitem', { name: /Rename/ }).click();
	const name = page.getByRole('textbox', { name: 'Conversation name' });
	await name.fill('Login fixed');
	await name.press('Enter');
	await expect(page.getByRole('tab', { name: /Login fixed/ })).toBeVisible({ timeout: 2_000 });
	await expect(explorer.getByRole('button', { name: /Login fixed/ })).toBeVisible();

	const panes = main.locator('[data-pane-id]');
	const open = (file: string) => main.getByRole('button', { name: new RegExp(file) }).first();
	await open('attached').click();
	const viewer = main.getByRole('dialog', { name: 'attached.txt' });
	await expect(viewer).toBeVisible();
	await expect(panes).toHaveCount(1);
	await viewer.press('Escape');
	await expect(viewer).toHaveCount(0);
	await open('made').click();
	await expect(panes).toHaveCount(2);
});

test('desktop: nothing of it while conversations are off', async ({ page }) => {
	await installTauriMock(page, desktop(false));
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	const explorer = page.getByRole('navigation', { name: 'Explorer sidebar' });
	await expect(explorer.getByText('Agents you start in this project appear here.')).toBeVisible({ timeout: 60_000 });
	await expect(explorer.getByTitle('New session: a conversation or a terminal')).toHaveCount(0);
	const calls = await page.evaluate(
		() => (window as any).__IKENGA_E2E__.calls.map((c: { cmd: string }) => c.cmd) as string[]
	);
	expect(calls).not.toContain('session_list');
});

const TERMINAL = {
	terminal_id: 'c1',
	pty_id: 'e2e-pty-1',
	since: NOW,
	by: { via: 'device', name: 'Ned’s laptop' },
};
const HANDED_OVER = [
	{ type: 'turn_started', turn_id: 't1' },
	{ type: 'user_message', client_id: 'c', content: [{ type: 'text', text: 'Look at this' }] },
	{ type: 'turn_ended', turn_id: 't1', reason: 'end_turn' },
];

/** A server whose conversation `s1` is here or in a terminal; `move` tells
 *  whoever follows it. */
async function hosted(page: Page, engine: string, inTerminal: boolean) {
	const socket: { ws?: { send(m: string): void } } = {};
	const state = (away: boolean) => ({
		turn_started_at: null,
		controller: away ? 'terminal' : 'conversation',
		terminal: away ? TERMINAL : null,
		session: {
			...SESSIONS.find((s) => s.id === 's1'),
			engine_id: engine,
			state: away ? 'in_terminal' : 'idle',
		},
	});
	await page.routeWebSocket(/\/ws\/chat\//, (ws) => {
		socket.ws = ws;
		ws.onMessage((m) => {
			if (!String(m).includes('attach')) return;
			ws.send(
				JSON.stringify({
					type: 'hello',
					epoch: 'e',
					first_seq: 1,
					last_seq: HANDED_OVER.length,
					after_seq: 0,
					...state(inTerminal),
					capabilities: { modes: ['default'], images: true, open_in_terminal: true },
					can: { send: true, set_mode: true, reason: null },
				})
			);
			HANDED_OVER.forEach((event, i) =>
				ws.send(JSON.stringify({ type: 'event', seq: i + 1, time: NOW, event }))
			);
		});
	});
	return (away: boolean) => socket.ws?.send(JSON.stringify({ type: 'state', ...state(away) }));
}

test('desktop: a conversation goes to a terminal, after saying whose rules apply', async ({
	page,
}) => {
	const { responses } = desktop(true);
	const host = await installRemoteMock(page, {
		tier: 't0',
		responses: { ...responses, session_open_terminal: TERMINAL, session_take_back: null },
	});
	const move = await hosted(page, 'opencode', false);
	await page.goto('/?token=x', { waitUntil: 'domcontentloaded' });
	const explorer = page.getByRole('navigation', { name: 'Explorer sidebar' });
	await explorer.getByRole('button', { name: /Fix login redirect/ }).click({ timeout: 60_000 });
	const main = page.getByRole('main');
	await main.getByRole('button', { name: 'Open in terminal' }).click();
	const dialog = page.getByRole('dialog');
	await expect(dialog).toContainText('without asking');
	await shot(page, 'terminal-ask');
	expect(host.calls.some((c) => c.cmd === 'session_open_terminal')).toBe(false);
	await dialog.getByRole('button', { name: 'Open in terminal' }).click();
	const tabs = page.getByRole('tab', { name: /Fix login redirect/ });
	await expect(tabs).toHaveCount(2);
	await expect(tabs.last()).toContainText('(terminal)');
	move(true);
	await tabs.first().click();
	const note = main.getByRole('note');
	await expect(note).toContainText('in a terminal');
	await expect(main.getByRole('combobox', { name: /Message/ })).toHaveCount(0);
	await shot(page, 'terminal-away');
	await note.getByRole('button', { name: 'Show terminal' }).click();
	await expect(tabs).toHaveCount(2);
	await tabs.first().click();
	await note.getByRole('button', { name: 'Continue here' }).click();
	await page.getByRole('button', { name: 'End it and continue here' }).click();
	await expect
		.poll(() => host.calls.find((c) => c.cmd === 'session_take_back')?.args)
		.toMatchObject({ sessionId: 's1', end: true });
	move(false);
	await expect(main.getByRole('combobox', { name: /Message/ })).toBeVisible();
});

test('phone: a conversation in a terminal can be brought back, not sent there', async ({
	page,
}) => {
	const host = await phone(page);
	host.respond('session_take_back', null);
	const move = await hosted(page, 'claude-code', true);
	await page.goto('/remote?session=s1', { waitUntil: 'domcontentloaded' });
	const note = page.getByRole('note');
	await expect(note).toContainText('Ned’s laptop', { timeout: 60_000 });
	await expect(note.getByRole('button', { name: 'Show terminal' })).toHaveCount(0);
	await expectFits(page);
	await shot(page, 'phone-terminal');
	await note.getByRole('button', { name: 'Continue here' }).click();
	const dialog = page.getByRole('dialog');
	await expect(dialog).toContainText('still running');
	for (const b of await dialog.getByRole('button').all()) {
		expect((await b.boundingBox())?.height).toBeGreaterThanOrEqual(44);
	}
	await shot(page, 'phone-terminal-end');
	await page.getByRole('button', { name: 'End it and continue here' }).click();
	move(false);
	await expect(page.getByRole('combobox')).toBeVisible();
	await page.getByRole('button', { name: 'Conversation actions' }).click();
	await expect(page.getByRole('menuitem', { name: /Open in terminal/ })).toHaveCount(0);
});
