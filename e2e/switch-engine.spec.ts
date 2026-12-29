// Going on with another engine inside a conversation (docs/chat/spec.md §5.5):
// the menu, what is said before anything goes to another company, the switch
// and the way back. The host is mocked, so no engine runs. What the new one is
// told is checked in `session_host/tests.rs`.

import { expect, type Page, test } from '@playwright/test';

import { installRemoteMock } from './fixtures/remote-mock';

const NOW = Date.now();
const SHOTS = process.env.IKENGA_E2E_SHOTS;
const NAMES: Record<string, string> = { 'claude-code': 'Claude', codex: 'Codex' };
const SONNET = 'claude-sonnet-5-6';

const SESSION = {
	id: 's1',
	engine_id: 'claude-code',
	title: 'Fix login redirect',
	cwd: '/w/shop',
	project_id: 'shop',
	model: SONNET as string | null,
	mode: 'default',
	state: 'idle',
	error: null,
	started_at: null,
	last_seen_at: new Date(NOW - 4 * 60_000).toISOString(),
	archived_at: null,
};
const PROJECT = {
	id: 'shop',
	display_name: 'web-app',
	root_path: '/w/shop',
	icon: null,
	color: null,
	description: null,
	position: 0,
	is_default: false,
	created_at: 0,
	archived_at: null,
};
const SAID = [
	{ type: 'turn_started', turn_id: 't1', engine: 'claude-code' },
	{ type: 'user_message', client_id: 'c', content: [{ type: 'text', text: 'Look at this' }] },
	{ type: 'turn_ended', turn_id: 't1', reason: 'end_turn' },
];
const agent = (id: string, authed = true) => ({ id, display: id, authed, unavailable: null });
const responses = {
	settings_read_file: { effective: { workspace: { conversations: true } } },
	session_list: [SESSION],
	project_list: [PROJECT],
	project_get_active: PROJECT,
	detect_agents: [agent('claude-code'), agent('codex'), agent('opencode', false)],
	session_models: ['gpt-5.5', 'gpt-5.5-mini'],
};

/** The phone's own screen shows nothing before it knows what it may do. */
const onPhone = {
	...responses,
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
	notifications_list: [],
	pty_terminal_list: [],
	chi_list: [],
	pa_actions_list: [],
	project_artifacts_walk: [],
};

/** A server that has the conversation, and answers a switch as the real one
 *  does: the event, then the state. Returns what it was asked. */
async function hosted(page: Page, over: Partial<typeof SESSION> = {}) {
	const asked: Record<string, unknown>[] = [];
	let session = { ...SESSION, ...over };
	const events: Record<string, unknown>[] = [...SAID];
	const state = () => ({
		session,
		turn_started_at: null,
		controller: 'conversation',
		terminal: null,
		capabilities: {
			modes: ['default', 'plan', 'auto', 'bypassPermissions'],
			images: true,
			set_model: true,
			open_in_terminal: false,
		},
	});
	await page.routeWebSocket(/\/ws\/chat\//, (ws) => {
		const event = (i: number) =>
			ws.send(JSON.stringify({ type: 'event', seq: i + 1, time: NOW, event: events[i] }));
		ws.onMessage((raw) => {
			const m = JSON.parse(String(raw));
			if (m.type === 'attach') {
				ws.send(
					JSON.stringify({
						type: 'hello',
						epoch: 'e',
						first_seq: 1,
						last_seq: events.length,
						after_seq: 0,
						...state(),
						can: { send: true, set_mode: true, skip_everything: true, reason: null },
					})
				);
				for (let i = 0; i < events.length; i++) event(i);
			} else if (m.type === 'switch_engine') {
				asked.push(m);
				const previous = { engine: session.engine_id, model: session.model };
				session = {
					...session,
					engine_id: m.engine,
					model: m.model ?? null,
					mode: session.mode === 'bypassPermissions' ? 'default' : session.mode,
					state: 'parked',
				};
				const name = NAMES[m.engine];
				const message = `${name} answers from here.`;
				events.push({ ...m, type: 'engine_changed', name, previous, message });
				event(events.length - 1);
				ws.send(JSON.stringify({ type: 'state', ...state() }));
			}
		});
	});
	return asked;
}

async function shot(page: Page, name: string) {
	if (SHOTS) await page.screenshot({ path: `${SHOTS}/switch-engine-${name}.png` });
}

test('desktop: from Claude to Codex and back, after saying who gets it', async ({ page }) => {
	const errors: string[] = [];
	page.on('pageerror', (e) => errors.push(e.message));
	const host = await installRemoteMock(page, { tier: 't0', responses });
	const asked = await hosted(page);
	await page.goto('/?token=x', { waitUntil: 'domcontentloaded' });
	await page
		.getByRole('navigation', { name: 'Explorer sidebar' })
		.getByRole('button', { name: /Fix login redirect/ })
		.click({ timeout: 60_000 });
	const main = page.getByRole('main');
	const menu = main.getByRole('button', { name: /, mode Ask first$/ });
	// A screen reader is told as well, outside the log.
	const log = main.getByRole('log', { name: 'Messages' });
	await expect(menu).toHaveAccessibleName('Model Sonnet 5.6, mode Ask first');

	await menu.click();
	await expect(page.getByText('Continue with another engine')).toBeVisible();
	await expect(page.getByRole('menuitem', { name: /^OpenCode/ })).toContainText('Not signed in');
	const models = () => host.calls.filter((c) => c.cmd === 'session_models');
	expect(models()).toEqual([]);
	await page.getByRole('menuitem', { name: /^Codex/ }).click();
	await expect(page.getByRole('menuitem', { name: 'GPT-5.5', exact: true })).toBeVisible();
	expect(models().map((c) => c.args)).toEqual([{ engineId: 'codex', cwd: '/w/shop' }]);
	await shot(page, 'menu');
	await page.getByRole('menuitem', { name: 'GPT-5.5', exact: true }).click();

	// Nothing goes until that is answered, and staying leaves all as it was.
	const dialog = page.getByRole('dialog');
	await expect(dialog).toContainText('normally OpenAI');
	await shot(page, 'confirm');
	await dialog.getByRole('button', { name: 'Stay with Claude' }).click();
	await expect(dialog).toHaveCount(0);
	expect(asked).toEqual([]);
	await expect(menu).toHaveAccessibleName('Model Sonnet 5.6, mode Ask first');

	await menu.click();
	const codex = page.getByRole('menuitem', { name: /^Codex/ });
	await expect(codex).toContainText('Models from OpenAI');
	const chosen = page.getByRole('menuitem', { name: 'GPT-5.5', exact: true });
	// Its models can still be unfolded from before.
	if ((await codex.getAttribute('aria-expanded')) !== 'true') await codex.click();
	await chosen.click();
	await dialog.getByRole('button', { name: 'Continue with GPT-5.5' }).click();
	await expect
		.poll(() => asked)
		.toEqual([{ type: 'switch_engine', engine: 'codex', model: 'gpt-5.5' }]);
	await expect(log.getByText('Codex answers from here.')).toBeVisible();
	await expect(menu).toHaveAccessibleName('Model GPT-5.5, mode Ask first');
	await expect(main.getByRole('combobox', { name: 'Message Codex' })).toBeVisible();
	await shot(page, 'switched');

	// And back.
	await menu.click();
	const claude = page.getByRole('menuitem', { name: /^Claude/ });
	await expect(claude).toContainText('Models from Anthropic');
	await claude.click();
	await page.getByRole('menuitem', { name: 'Sonnet 5.6', exact: true }).click();
	await dialog.getByRole('button', { name: 'Continue with Sonnet 5.6' }).click();
	await expect
		.poll(() => asked.at(-1))
		.toEqual({
			type: 'switch_engine',
			engine: 'claude-code',
			model: SONNET,
		});
	await expect(log.getByText('Claude answers from here.')).toBeVisible();
	await expect(menu).toHaveAccessibleName('Model Sonnet 5.6, mode Ask first');
	expect(errors).toEqual([]);
});

test('phone: what is said before a switch fits, and Skip all permissions stays behind', async ({
	page,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await installRemoteMock(page, { tier: 't0', responses: onPhone });
	const asked = await hosted(page, { mode: 'bypassPermissions' });
	await page.goto('/remote?session=s1', { waitUntil: 'domcontentloaded' });
	await page.getByRole('button', { name: /^Model Sonnet 5\.6/ }).click({ timeout: 60_000 });
	const codex = page.getByRole('menuitem', { name: /^Codex/ });
	await expect(codex).toContainText('Models from OpenAI');
	await codex.click();
	await page.getByRole('menuitem', { name: 'Default model' }).click();
	const dialog = page.getByRole('dialog');
	await expect(dialog).toContainText('Codex asks first');
	for (const b of await dialog.getByRole('button').all()) {
		const box = await b.boundingBox();
		expect(box?.height).toBeGreaterThanOrEqual(44);
		expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
	}
	await shot(page, 'phone-confirm');
	await dialog.getByRole('button', { name: 'Continue with Codex' }).click();
	await expect.poll(() => asked).toEqual([{ type: 'switch_engine', engine: 'codex' }]);
	await expect(page.getByRole('button', { name: 'Default model, mode Ask first' })).toBeVisible();
});
