// The list of past sessions: every record of Claude's, and Ikenga's own conversations.

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import {
	installTauriMock,
	invokedCommands,
	MOCK_SEAT_PROJECT,
	type MockResponses,
	seatResponses,
	seatTerminalResponses,
	setMockResponse,
} from './fixtures/tauri-mock';

const ROOT = MOCK_SEAT_PROJECT.root_path;
const id = (n: number) => `${String(n).padStart(8, '0')}-2222-4333-8444-555555555555`;
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const past = (n: number, name: string | null, hours: number, over: object = {}) => ({
	session: id(n),
	name,
	folder: `${ROOT}/apps/site`,
	there: true,
	away: false,
	began: ago(hours + 1.1),
	ended: ago(hours),
	touched: Date.now() - hours * 3_600_000,
	model: 'claude-opus-5-6',
	cost: 1.12,
	wsl: null,
	...over,
});
const inWsl = (n: number) => ({
	distro: 'Ubuntu',
	record: `/home/ada/.claude/projects/-home-ada-shop/${id(n)}.jsonl`,
});
const ROWS = [
	past(1, 'Tighten the landing page copy and keep both sections', 0.1),
	past(2, 'Fix the rounding of three-way splits', 26, { cost: 0.42 }),
	past(3, 'Try the new build', 27, { folder: `${ROOT}/old`, there: false, cost: null }),
	past(4, 'Look at the logs', 50, { folder: '/home/ada/shop', wsl: inWsl(4), there: null }),
	past(5, null, 51, { folder: '/home/ada/shop', wsl: inWsl(5), there: null, cost: null }),
	past(6, 'Notes for the talk', 80, { folder: '/home/e2e/talk', cost: 0.003 }),
];
const list = (rows: object[], over: object = {}) => ({
	list: 1,
	restarted: false,
	rows,
	next: rows.length,
	total: rows.length,
	keptDays: 30,
	...over,
});
const LAYOUT = {
	version: 1,
	root: {
		type: 'leaf',
		id: 'L1',
		tabs: [{ kind: 'route', path: '/past-sessions' }],
		activeTabIdx: 0,
	},
	focusedId: 'L1',
	closedHistory: [],
};
const conversation = {
	id: '11111111-2222-4333-8444-555555555555',
	engine_id: 'codex',
	title: 'Which queue is slow?',
	cwd: ROOT,
	project_id: MOCK_SEAT_PROJECT.id,
	model: null,
	mode: 'default',
	state: 'idle',
	error: null,
	started_at: ago(5),
	last_seen_at: ago(4),
	archived_at: 1,
};

const saved = (more: MockResponses = {}): MockResponses => ({
	...seatResponses(),
	...seatTerminalResponses(),
	chi_list: [],
	project_artifacts_walk: [],
	notifications_list: [],
	git_status: null,
	pty_terminal_list: [],
	fs_stat: { size: 0, isDir: true, modifiedMs: 0, mime: '' },
	'plugin:sql|select': {
		__byArg: {
			key: 'values',
			values: { '["workspace.pane-tree"]': [{ value: JSON.stringify(LAYOUT) }] },
			fallback: [],
		},
	},
	session_list: { __byArg: { key: 'archived', values: { true: [conversation] }, fallback: [] } },
	past_sessions_page: list(ROWS),
	past_sessions_wsl: { running: [], asleep: [] },
	past_sessions_look_in_wsl: false,
	past_session_touched: null,
	session_replay_page: {
		status: 'ok',
		entries: [
			{ kind: 'you', text: 'Hello', pictures: 0, off: 0, part: 0, at: ago(1) },
			{ kind: 'said', text: 'Done', done: true, off: 100, part: 0, at: ago(1) },
		],
		next: 200,
		size: 200,
		restarted: false,
		beginsLater: false,
		keptDays: 30,
	},
	session_replay_cost: null,
	...more,
});

async function open(page: Page, responses: MockResponses, mode: 'dark' | 'light' = 'dark') {
	await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
	await page.addInitScript(
		([m]) => {
			localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi']));
			localStorage.setItem(
				'ikenga.theme',
				JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
			);
		},
		[mode]
	);
	await installTauriMock(page, { responses });
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	const past = page.getByRole('region', { name: 'Past sessions' });
	await expect(past).toBeVisible();
	return past;
}

const shot = (page: Page, info: TestInfo, name: string) => {
	const dir = process.env.REPLAY_SCREENSHOT_DIR;
	return page.screenshot({ path: dir ? path.join(dir, name) : info.outputPath(name) });
};
const rowsOf = (past: ReturnType<Page['locator']>) => past.locator('[data-past]');
const cmds = async (page: Page) => (await invokedCommands(page)).map((c) => c.cmd);

for (const mode of ['dark', 'light'] as const) {
	test(`the sessions of a project, and of all (${mode})`, async ({ page }, info) => {
		const past = await open(page, saved(), mode);
		await expect(rowsOf(past)).toHaveCount(4);
		await expect(past.getByText('4 sessions')).toBeVisible();
		await expect(past.getByText('Claude deletes its records after 30 days.')).toBeVisible();
		await shot(page, info, `past-project-${mode}.png`);

		await past.getByRole('tab', { name: 'All projects' }).click();
		await expect(rowsOf(past)).toHaveCount(7);
		await expect(past.getByText('WSL, Ubuntu').first()).toBeVisible();
		await expect(past.getByText('Session in ~/shop')).toBeVisible();
		await expect(past.getByRole('button', { name: /^Codex Which queue/ })).toBeVisible();
		await shot(page, info, `past-all-${mode}.png`);

		await past.getByRole('searchbox').fill('shop logs');
		await expect(rowsOf(past)).toHaveCount(1);
		await past.getByRole('searchbox').fill('nothing like it');
		await expect(past.getByText('No session fits')).toBeVisible();
		// Looking starts nothing.
		for (const no of ['pty_spawn', 'session_get']) expect(await cmds(page)).not.toContain(no);
	});
}

test('a click shows what was done there, and back is the same place', async ({ page }) => {
	const past = await open(page, saved());
	const row = past.getByRole('button', { name: /^Claude Fix the rounding/ });
	await row.click();
	const replay = page.getByRole('region', { name: 'Replay' });
	await expect(replay.getByRole('region', { name: 'Summary' })).toBeVisible();
	await replay.getByRole('tab', { name: 'Past sessions' }).click();
	await expect(row).toBeFocused();
	await page.keyboard.press('ArrowUp');
	await expect(past.getByRole('button', { name: /Which queue is slow/ }).first()).toBeFocused();
	await page.keyboard.press('Home');
	await expect(past.getByRole('button', { name: /^Claude Tighten/ })).toBeFocused();
	const asked = (await invokedCommands(page)).find((c) => c.cmd === 'session_replay_page');
	expect(asked?.args).toMatchObject({ sessionId: id(2), wsl: null });
	expect(await cmds(page)).not.toContain('pty_spawn');
});

test('one in WSL is asked for in WSL', async ({ page }) => {
	const past = await open(page, saved());
	await past.getByRole('tab', { name: 'All projects' }).click();
	await past.getByRole('button', { name: /^Claude Look at the logs/ }).click();
	await expect(page.getByRole('region', { name: 'Replay' })).toBeVisible();
	const asked = (await invokedCommands(page)).find((c) => c.cmd === 'session_replay_page');
	expect(asked?.args.wsl).toEqual(inWsl(4));
});

test('resuming one starts Claude in its folder, and only on a click', async ({ page }) => {
	const past = await open(page, saved());
	// Its folder is gone: there is no button.
	await expect(past.getByText('folder is gone')).toBeVisible();
	await expect(past.getByRole('button', { name: 'Resume: Try the new build' })).toHaveCount(0);
	expect(await cmds(page)).not.toContain('pty_spawn');
	await past.getByRole('button', { name: /^Resume: Fix the rounding/ }).click();
	await expect.poll(async () => (await cmds(page)).includes('pty_spawn')).toBe(true);
	const spawn = (await invokedCommands(page)).find((c) => c.cmd === 'pty_spawn');
	const args = JSON.stringify(spawn?.args);
	expect(args).toContain(`--resume' '${id(2)}`.replace(/'/g, "'"));
	expect(args).toContain(`${ROOT}/apps/site`);
	// It goes on with its own model.
	expect(args).not.toContain('--model');
});

test('one that may be open in another program is asked about first', async ({ page }, info) => {
	const past = await open(page, saved({ past_session_touched: Date.now() - 60_000 }));
	await expect(past.getByText('maybe still open elsewhere')).toHaveCount(1);
	const resume = past.getByRole('button', { name: /^Resume: Fix the rounding/ });
	// It was quiet when the list was read, and isn't now.
	await resume.click();
	const ask = page.getByRole('dialog', { name: 'This session may still be open somewhere else' });
	await expect(ask.getByRole('button', { name: 'Cancel' })).toBeFocused();
	await shot(page, info, 'past-ask-dark.png');
	await ask.getByRole('button', { name: 'Cancel' }).click();
	expect(await cmds(page)).not.toContain('pty_spawn');
	await resume.click();
	await ask.getByRole('button', { name: 'Resume anyway' }).click();
	await expect.poll(async () => (await cmds(page)).includes('pty_spawn')).toBe(true);
});

test('what is in WSL is looked for where it runs, and elsewhere only when asked', async ({
	page,
}, info) => {
	const some = { past_sessions_page: list(ROWS.slice(0, 3)) };
	const distros = { running: ['Debian'], asleep: ['Ubuntu'] };
	const past = await open(page, saved({ ...some, past_sessions_wsl: distros }));
	await past.getByRole('tab', { name: 'All projects' }).click();
	await expect(rowsOf(past)).toHaveCount(4);
	await expect(past.getByText('Ubuntu isn’t running, so there can be more.')).toBeVisible();
	await shot(page, info, 'past-wsl-dark.png');
	await setMockResponse(page, 'past_sessions_page', list(ROWS));
	await setMockResponse(page, 'past_sessions_look_in_wsl', true);
	await past.getByRole('button', { name: 'Look in WSL too' }).click();
	await expect(rowsOf(past)).toHaveCount(7);
	await expect(past.getByRole('button', { name: 'Look in WSL too' })).toHaveCount(0);
	const looks = (await invokedCommands(page)).filter((c) => c.cmd === 'past_sessions_look_in_wsl');
	expect(looks.map((c) => c.args.distro)).toEqual(['Debian', 'Ubuntu']);
});

test('five thousand come in pieces and stay quick', async ({ page }) => {
	const all = Array.from({ length: 5_000 }, (_, i) => past(i, `Session number ${i}`, i / 10));
	const pieces = Object.fromEntries(
		Array.from({ length: 25 }, (_, i) => [
			String(i * 200),
			list(all.slice(i * 200, i * 200 + 200), { next: i * 200 + 200, total: 5_000 }),
		])
	);
	const pages = { __byArg: { key: 'from', values: pieces, fallback: list([]) } };
	const view = await open(page, saved({ past_sessions_page: pages, session_list: [] }));
	await expect(view.getByText('5,000 sessions')).toBeVisible();
	expect(await rowsOf(view).count()).toBeLessThan(60);
	await rowsOf(view).first().focus();
	await page.keyboard.press('End');
	await expect(view.getByRole('button', { name: /^Claude Session number 4999/ })).toBeFocused();
	const began = Date.now();
	await view.getByRole('searchbox').fill('4711');
	await expect(rowsOf(view)).toHaveCount(1);
	expect(Date.now() - began).toBeLessThan(2000);
});

test('when it can’t be read it says so, and none is said as that', async ({ page }) => {
	const view = await open(page, saved({ session_list: [], past_sessions_page: { __error: 'no' } }));
	await expect(view.getByText('Couldn’t read Claude’s records')).toBeVisible();
	await setMockResponse(page, 'past_sessions_page', list([]));
	await view.getByRole('button', { name: 'Try again' }).click();
	await expect(view.getByText('No past sessions yet')).toBeVisible();
});

test('in a narrow pane', async ({ page }, info) => {
	await page.setViewportSize({ width: 480, height: 900 });
	const view = await open(page, saved(), 'light');
	await expect(rowsOf(view)).toHaveCount(4);
	expect(await view.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(false);
	await shot(page, info, 'past-narrow-light.png');
});

test('the sidebar and Ctrl+K lead to it', async ({ page }) => {
	const home = { ...LAYOUT, root: { ...LAYOUT.root, tabs: [{ kind: 'route', path: '/todos' }] } };
	const responses = saved({
		'plugin:sql|select': {
			__byArg: {
				key: 'values',
				values: { '["workspace.pane-tree"]': [{ value: JSON.stringify(home) }] },
				fallback: [],
			},
		},
	});
	for (const way of ['sidebar', 'palette']) {
		await installTauriMock(page, { responses });
		await page.goto('/', { waitUntil: 'domcontentloaded' });
		if (way === 'sidebar') {
			await page.getByRole('button', { name: 'Past sessions', exact: true }).click();
		} else {
			await expect(page.getByRole('button', { name: 'Past sessions', exact: true })).toBeVisible();
			await page.keyboard.press('Control+k');
			await page.keyboard.type('past sess');
			await page.keyboard.press('Enter');
		}
		await expect(page.getByRole('region', { name: 'Past sessions' })).toBeVisible();
	}
});
