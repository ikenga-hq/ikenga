// Searching what was said (docs/chat/spec.md §6.7): from ⌘K on the desktop
// and from Chats on the phone, to the message itself, however far back it is.

import { expect, type Page, test } from '@playwright/test';

import { installRemoteMock } from './fixtures/remote-mock';

const NOW = Date.now();
const SHOTS = process.env.IKENGA_E2E_SHOTS;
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
const PAIRED = {
	tier: 't0',
	store: 'ok',
	principal: { principalId: 'p', username: 'ada', isAdmin: false },
	credential: { via: 'device', deviceId: 'd', tier: 'approve' },
	caps: ['files', 'sessions', 'dispatch', 'approve'],
	adminStrength: false,
	publicUrl: null,
	sharingEnabled: false,
	share: null,
};
const session = (id: string, title: string, over = {}) => ({
	id,
	engine_id: 'claude-code',
	title,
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
const LONG = session('s1', 'Fix login redirect');
const OLD = session('s2', 'Redirect notes', { archived_at: NOW, state: 'parked' });

/** 3000 turns, 12,000 events. In turn 500 the engine said the words, near the
 *  end of a long answer. */
const TURNS = 3000;
const AT = 500;
const FAR = `${'This paragraph is only here to be long, so that the answer fills the screen.\n\n'.repeat(30)}The **redirect** loops because the café cookie is never set.`;
const eventsOf = (n: number) => {
	const at = (n - 1) * 4;
	const answer = n === AT ? FAR : `Answer ${n}.`;
	return [
		{ type: 'turn_started', turn_id: `t${n}` },
		{ type: 'user_message', client_id: `c${n}`, content: [{ type: 'text', text: `Prompt ${n}` }] },
		{
			sessionUpdate: 'agent_message_chunk',
			messageId: `m${n}`,
			content: { type: 'text', text: answer },
		},
		{ type: 'turn_ended', turn_id: `t${n}`, reason: 'end_turn', duration_ms: 1000 },
	].map((event, i) => ({
		type: 'event',
		seq: at + i + 1,
		time: NOW - (TURNS - n) * 60_000,
		event,
	}));
};
const EVENTS = Array.from({ length: TURNS }, (_, i) => eventsOf(i + 1)).flat();
const GOAL = (AT - 1) * 4 + 3;

const found = {
	...LONG,
	matches: [
		{
			seq: GOAL,
			time: NOW - 2_500 * 60_000,
			from: 'engine',
			line: [
				{ text: 'The ' },
				{ text: 'redirect', hit: true },
				{ text: ' loops because the café cookie is never set.' },
			],
		},
	],
	more: false,
};

async function server(page: Page, on: 'desktop' | 'phone') {
	const mock = await installRemoteMock(page, {
		tier: 't0',
		responses: {
			...(on === 'phone' ? { access_status: PAIRED } : {}),
			settings_read_file: { effective: { workspace: { conversations: true } } },
			session_list: [LONG],
			project_list: [PROJECT],
			project_get_active: PROJECT,
			notifications_list: [],
			chi_list: [],
			pty_terminal_list: [],
			pa_actions_list: [],
			project_artifacts_walk: [],
		},
	});
	const pages: number[] = [];
	const searches: string[] = [];
	await page.route('**/api/rpc', async (route) => {
		const { cmd, args } = route.request().postDataJSON() ?? {};
		if (cmd === 'session_events') {
			pages.push(args.beforeSeq);
			const events = EVENTS.filter((e) => e.seq < args.beforeSeq).slice(-args.limit);
			return route.fulfill({
				json: { ok: true, data: { cwd: '/w/shop', epoch: 'e', events } },
			});
		}
		if (cmd === 'session_search') {
			searches.push(args.query);
			const hit = 'redirect'.startsWith(args.query);
			// First the names, then, a moment later, what was said.
			const data = args.next
				? { titles: [], found: hit ? [found] : [], next: null }
				: { titles: hit ? [LONG, OLD] : [], found: [], next: 'on' };
			return route.fulfill({ json: { ok: true, data } });
		}
		return route.fallback();
	});
	await page.routeWebSocket(/\/ws\/chat\//, (ws) =>
		ws.onMessage((m) => {
			if (!String(m).includes('attach')) return;
			const last = EVENTS.length;
			const hello = {
				type: 'hello',
				epoch: 'e',
				first_seq: 1,
				last_seq: last,
				after_seq: last - 200,
				turn_started_at: null,
				controller: 'conversation',
				session: LONG,
				capabilities: { modes: ['default'], images: true },
				can: { send: true, set_mode: true, reason: null },
			};
			ws.send(JSON.stringify(hello));
			for (const e of EVENTS.slice(-200)) ws.send(JSON.stringify(e));
		})
	);
	return { ...mock, pages, searches };
}

const shot = async (page: Page, name: string) => {
	if (SHOTS) await page.screenshot({ path: `${SHOTS}/conversation-search-${name}.png` });
};

/** The words are on screen, marked, in the message that has the focus. */
async function expectThere(page: Page) {
	const message = page.locator('.tl [data-found]');
	await expect(message).toContainText('loops because the café cookie');
	await expect(message).toBeFocused();
	await expect(message.getByText('redirect', { exact: true })).toBeInViewport();
	expect(
		await page.evaluate(() =>
			[...((CSS as any).highlights.get('tl-found') ?? [])].map((r) => String(r))
		)
	).toEqual(['redirect']);
}

test('desktop: ⌘K finds a message far back, opens it there, and reads on both ways', async ({
	page,
}) => {
	const { pages, searches } = await server(page, 'desktop');
	await page.goto('/?token=x', { waitUntil: 'domcontentloaded' });
	await page.getByTestId('title-search').click({ timeout: 60_000 });
	const dialog = page.getByRole('dialog', { name: 'Command palette' });
	await page.keyboard.type('redirect', { delay: 30 });
	const messages = dialog.locator('[data-search-group="messages"]');
	await expect(messages.getByRole('option')).toHaveCount(1);
	await expect(messages).toContainText('claude in Fix login redirect');
	await expect(messages.locator('strong')).toHaveText('redirect');
	await expect(dialog.locator('[data-search-group="conversations"]')).toContainText('archived');
	// Not once for each letter.
	expect(searches).toEqual(['redirect', 'redirect']);
	await shot(page, 'desktop-results');
	await messages.getByRole('option').click();

	await expectThere(page);
	// One page, not the 9,800 events in between; the rest is what the view
	// keeps ready above and below.
	expect(pages[0]).toBe(GOAL + 121);
	expect(pages.length).toBeLessThan(6);
	await shot(page, 'desktop-message');

	const log = page.getByRole('log', { name: 'Messages' });
	const turn = (n: number) => log.getByText(`Prompt ${n}`, { exact: true });
	await expect(turn(AT + 1)).toBeInViewport();
	const scrollTo = async (n: number, by: number) => {
		await expect(async () => {
			await log.evaluate((el, by) => el.scrollBy(0, by), by);
			await expect(turn(n)).toBeAttached({ timeout: 200 });
		}).toPass({ intervals: [50] });
	};
	// Past what the first page held, both ways.
	await scrollTo(AT + 80, 1200);
	await scrollTo(AT - 60, -1200);
	// A repeat asks nothing twice.
	expect(new Set(pages).size).toBe(pages.length);
	expect(pages.length).toBeLessThan(12);
	await page.getByRole('button', { name: 'Jump to latest' }).click();
	await expect(turn(TURNS)).toBeInViewport();
	await expect(page.getByRole('button', { name: 'Jump to latest' })).toHaveCount(0);
});

test('phone: Chats finds a message far back, and Back returns to the results', async ({ page }) => {
	const { pages } = await server(page, 'phone');
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto('/remote?token=x', { waitUntil: 'domcontentloaded' });
	await page.getByRole('tab', { name: 'Chats' }).click({ timeout: 60_000 });
	const box = page.getByRole('searchbox', { name: 'Search sessions and messages' });
	await box.fill('redirect');
	await expect(page.getByRole('list', { name: 'Sessions' })).toContainText('Archived');
	const messages = page.getByRole('region', { name: 'Messages' });
	const result = messages.getByRole('button');
	await expect(result).toContainText('Claude in Fix login redirect');
	const size = (await result.boundingBox())!;
	expect(size.height).toBeGreaterThanOrEqual(44);
	expect(size.x + size.width).toBeLessThanOrEqual(390);
	await shot(page, 'phone-results');
	await result.click();

	await expectThere(page);
	expect(pages[0]).toBe(GOAL + 121);
	await shot(page, 'phone-message');

	await page.getByRole('button', { name: 'Back to conversations' }).click();
	await expect(box).toHaveValue('redirect');
	await expect(result).toBeVisible();
	await box.fill('nothing like it');
	await expect(page.getByText('Nothing matches.')).toBeVisible();
});
