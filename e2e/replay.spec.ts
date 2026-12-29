// Replay: what Claude did in a session, from its record. In a terminal's own pane, for one that
// ended and one that runs.

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import {
	emitHostEvent,
	installTauriMock,
	invokedCommands,
	MOCK_SEAT_PROJECT,
	type MockResponses,
	seatResponses,
	seatTerminalResponses,
	setMockResponse,
} from './fixtures/tauri-mock';

const SESSION = '11111111-2222-4333-8444-555555555555';
const ROOT = MOCK_SEAT_PROJECT.root_path;
const DAY = new Date();
const at = (h: number, m: number, s = 0) => {
	const d = new Date(DAY);
	d.setHours(h, m, s, 0);
	return d.toISOString();
};

let off = 0;
const next = () => {
	off += 100;
	return off;
};
const tool = (id: string, name: string, act: string, target: string, when: string, note = '') => ({
	kind: 'tool',
	id,
	name,
	act,
	target,
	note,
	off: next(),
	part: 0,
	at: when,
});
const result = (id: string, when: string, over: object = {}) => ({
	kind: 'result',
	id,
	ok: true,
	denied: false,
	exit: null,
	added: 0,
	removed: 0,
	files: 0,
	why: '',
	off: next(),
	part: 0,
	at: when,
	...over,
});
const said = (text: string, when: string, done = false) => ({
	kind: 'said',
	text,
	done,
	off: next(),
	part: 0,
	at: when,
});

const HTML = `${ROOT}/apps/site/index.html`;
const ENTRIES = [
	{
		kind: 'you',
		text: 'Tighten the landing page copy and keep both sections',
		pictures: 0,
		off: next(),
		part: 0,
		at: at(10, 59),
	},
	...['index.html', 'proof.css', 'voice.md', 'README.md'].flatMap((f, i) => [
		tool(`r${i}`, 'Read', 'read', `${ROOT}/apps/site/${f}`, at(11, 1)),
		result(`r${i}`, at(11, 1)),
	]),
	tool('e1', 'Edit', 'edit', HTML, at(11, 8)),
	result('e1', at(11, 8), { added: 18, removed: 17 }),
	tool('b1', 'Bash', 'run', 'bun run build', at(11, 14), 'Build the site'),
	result('b1', at(11, 14, 6), { ok: false, exit: 1, why: 'unclosed section tag' }),
	tool('e2', 'Edit', 'edit', HTML, at(11, 15)),
	result('e2', at(11, 15), { added: 3, removed: 3 }),
	tool('b2', 'Bash', 'run', 'bun run build', at(11, 16), 'Build the site'),
	result('b2', at(11, 16, 9)),
	said('The new headline and both sections are in.', at(11, 40), true),
];
const SIZE = off + 100;
const PAGE = {
	status: 'ok',
	entries: ENTRIES,
	next: SIZE,
	size: SIZE,
	restarted: false,
	beginsLater: false,
	keptDays: 30,
	model: 'claude-opus-5-6',
};
const NONE = { ...PAGE, entries: [] };
const text = (t = '') => ({ text: t, from: 0, all: t.length });
const DETAIL = {
	text: text(),
	input: text(),
	output: text(),
	errors: text(),
	firstLine: null,
	files: [],
	moreFiles: 0,
	pictures: 0,
};
const EDIT = {
	...DETAIL,
	files: [
		{
			path: HTML,
			clipped: false,
			hunks: [
				{
					oldStart: 18,
					newStart: 18,
					lines: [
						' <section id="proof">',
						'-  <h2>Every split, settled to the cent</h2>',
						'+  <h2>Splits that add up</h2>',
						'   <p>See what each split is owed.</p>',
						'-  <a href="/start">Start</a>',
						'+  <a href="/start">Try your last quarter</a>',
						'-</div>',
						'+</section>',
					],
				},
			],
		},
	],
};
const FAILED = {
	...DETAIL,
	text: text('bun run build'),
	output: text(
		'Exit code 1\n\u001b[31merror\u001b[0m: unclosed section tag\n  at apps/site/index.html:22\n<img src="https://tracker.example/x.png" onerror="alert(1)">\n[docs](javascript:alert(1))'
	),
};
const byOff = (more: Record<string, object> = {}) => {
	const [first, last] = [
		ENTRIES.find((e) => 'id' in e && e.id === 'b1'),
		ENTRIES.find((e) => 'id' in e && e.id === 'e2'),
	];
	return {
		__byArg: {
			key: 'off',
			values: { [String(first?.off)]: FAILED, [String(last?.off)]: EDIT, ...more },
			fallback: { ...DETAIL, text: text('The new headline and both sections are in.') },
		},
	};
};
const pages = (first: object = PAGE, then: object = NONE) => ({
	__byArg: { key: 'from', values: { '0': first }, fallback: then },
});

const LAYOUT = {
	version: 1,
	root: {
		type: 'leaf',
		id: 'L1',
		tabs: [{ kind: 'terminal', sessionId: 'e2e-term-1' }],
		activeTabIdx: 0,
	},
	focusedId: 'L1',
	closedHistory: [],
};

function saved(tab: object, more: MockResponses = {}): MockResponses {
	const row = {
		id: 'e2e-term-1',
		title: 'Landing page copy',
		spec: { cwd: ROOT, cmd: ['claude'], wrap: { engine: 'claude' } },
		ptyId: null,
		lastClaudeSessionId: SESSION,
		mode: 'ephemeral',
		status: 'exited',
		wasRunning: false,
		exitCode: 0,
		createdAt: Date.now(),
		owner: { kind: 'sidepane' },
		...tab,
	};
	return {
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
				values: {
					'["terminal.tabs"]': [{ value: JSON.stringify([row]) }],
					'["workspace.pane-tree"]': [{ value: JSON.stringify(LAYOUT) }],
				},
				fallback: [],
			},
		},
		session_replay_page: pages(),
		session_replay_step: byOff(),
		session_replay_cost: 1.12,
		session_replay_search: { lines: [], next: SIZE, size: SIZE },
		...more,
	};
}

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
	await page.getByRole('button', { name: 'Replay', exact: true }).click();
	const replay = page.getByRole('region', { name: 'Replay' });
	await expect(replay).toBeVisible();
	return replay;
}

const shot = (page: Page, info: TestInfo, name: string) => {
	const dir = process.env.REPLAY_SCREENSHOT_DIR;
	return page.screenshot({ path: dir ? path.join(dir, name) : info.outputPath(name) });
};

for (const mode of ['dark', 'light'] as const) {
	test(`the steps of an ended session, and each in full (${mode})`, async ({ page }, info) => {
		const outside: string[] = [];
		page.on('request', (r) => {
			if (r.url().includes('tracker.example')) outside.push(r.url());
		});
		const replay = await open(page, saved({}), mode);
		await expect(replay.getByText('Ended')).toBeVisible();
		await expect(replay.getByRole('heading', { level: 1 })).toContainText('10:59 AM to 11:40 AM');
		const list = replay.getByRole('listbox', { name: 'Steps of this session' });
		await expect(list.getByRole('option')).toHaveCount(7);
		await expect(list.getByRole('option').nth(1)).toContainText('Read 4 files');
		// What all of it came to is what one sees first.
		const summary = replay.getByRole('region', { name: 'Summary' });
		await expect(summary).toContainText('41 min, from the first step to the last');
		await expect(summary).toContainText('$1.12');
		await expect(summary).toContainText('Opus');
		await expect(summary.getByRole('button', { name: /site\/index\.html/ })).toContainText(
			'+21 −20'
		);
		await expect(summary).toContainText('8 in all, 1 failed');
		await shot(page, info, `replay-ended-${mode}.png`);

		await list.getByRole('option', { name: /bun run build failed/ }).click();
		const detail = replay.getByRole('region', { name: 'The step you picked' });
		await expect(detail.getByText('It failed with exit code 1')).toBeVisible();
		await expect(detail.getByText('Exit code 1', { exact: false })).toHaveCount(1);
		// Somebody's text: nothing in it is drawn, opened or fetched.
		await expect(detail.locator('pre').last()).toContainText('error: unclosed section tag');
		await expect(detail.locator('pre').last()).toContainText('<img src="https://tracker.example');
		await expect(detail.locator('img, a')).toHaveCount(0);
		await shot(page, info, `replay-failed-${mode}.png`);

		await replay.getByRole('button', { name: 'Next' }).click();
		await expect(replay.getByText('Step 5 of 7')).toBeVisible();
		await expect(detail.getByText('Splits that add up')).toBeVisible();
		await shot(page, info, `replay-edit-${mode}.png`);
		expect(outside).toEqual([]);

		await replay.getByRole('tab', { name: 'Terminal' }).click();
		await expect(replay).toHaveCount(0);
		const names = (await invokedCommands(page)).map((c) => c.cmd);
		expect(names).not.toContain('pty_spawn');
	});
}

test('filter, find and the keys', async ({ page }) => {
	const replay = await open(page, saved({}));
	const list = replay.getByRole('listbox');
	await expect(list.getByRole('option')).toHaveCount(7);
	await expect(list).toBeFocused();
	await page.keyboard.press('Home');
	await expect(list.getByRole('option', { selected: true })).toContainText('You');
	await page.keyboard.press('ArrowDown');
	await expect(list.getByRole('option', { selected: true })).toContainText('Read 4 files');
	const picked = await list.getAttribute('aria-activedescendant');
	expect(await list.getByRole('option', { selected: true }).getAttribute('id')).toBe(picked);

	await replay.getByRole('combobox', { name: 'Which steps' }).selectOption('failed');
	await expect(list.getByRole('option')).toHaveCount(1);
	await replay.getByRole('combobox', { name: 'Which steps' }).selectOption('all');
	const edit = ENTRIES.find((e) => 'id' in e && e.id === 'e1');
	await setMockResponse(page, 'session_replay_search', {
		lines: [edit?.off],
		next: SIZE,
		size: SIZE,
	});
	await replay.getByRole('searchbox', { name: 'Find in this session' }).fill('headline');
	await expect(list.getByRole('option')).toHaveCount(1);
	await expect(replay.getByText('1 of 7 steps')).toBeVisible();
	await setMockResponse(page, 'session_replay_search', { lines: [], next: SIZE, size: SIZE });
	await replay.getByRole('searchbox').fill('nowhere');
	await expect(replay.getByText('No step fits.')).toBeVisible();
});

test('a running one goes on without moving what is read', async ({ page }, info) => {
	const running = {
		status: 'running',
		wasRunning: true,
		mode: 'persistent',
		ptyId: 'pty-e2e-1',
		claudeSessionId: SESSION,
		exitCode: null,
	};
	const replay = await open(page, saved(running));
	await expect(replay.getByText('Running')).toBeVisible();
	const list = replay.getByRole('listbox');
	await list
		.getByRole('option', { name: /Edited index.html/ })
		.last()
		.click();
	await expect(replay.getByText('Splits that add up')).toBeVisible();
	const more = [tool('b3', 'Bash', 'run', 'bun run preview', at(11, 41))];
	await setMockResponse(
		page,
		'session_replay_page',
		pages(PAGE, { ...NONE, entries: more, next: SIZE + 500, size: SIZE + 500 })
	);
	await expect(replay.getByRole('button', { name: '1 new step' })).toBeVisible();
	await setMockResponse(
		page,
		'session_replay_page',
		pages(PAGE, { ...NONE, next: SIZE + 500, size: SIZE + 500 })
	);
	await expect(replay.getByText('Splits that add up')).toBeVisible();
	await shot(page, info, 'replay-running-dark.png');
	await replay.getByRole('button', { name: '1 new step' }).click();
	await expect(replay.getByText('Still running.')).toBeVisible();
	await expect(list.getByRole('option').last()).toContainText('Still running');
	await expect(list.getByRole('option', { selected: true })).toContainText('bun run preview');
});

test('one that isn’t saved any more says so', async ({ page }, info) => {
	const gone = { ...NONE, status: 'gone', next: 0, size: 0 };
	const replay = await open(page, saved({}, { session_replay_page: gone }));
	await expect(replay.getByText('This session’s steps aren’t saved any more')).toBeVisible();
	await expect(replay.getByText(/deletes its records after 30 days/)).toBeVisible();
	await expect(replay.getByRole('button', { name: 'Resume' })).toHaveCount(0);
	await shot(page, info, 'replay-gone-dark.png');
});

test('one whose records are kept in another folder says that', async ({ page }) => {
	const unusual = { ...NONE, status: 'unusual', next: 0, size: 0 };
	const replay = await open(page, saved({}, { session_replay_page: unusual }));
	await expect(
		replay.getByText('This session’s record isn’t in Claude’s usual folder')
	).toBeVisible();
	await expect(replay.getByRole('button', { name: 'Resume' })).toBeVisible();
});

test('in a narrow pane it is the list or the step', async ({ page }, info) => {
	await page.setViewportSize({ width: 480, height: 900 });
	const replay = await open(page, saved({}), 'light');
	const list = replay.getByRole('listbox');
	await expect(replay.getByRole('region', { name: 'Summary' })).toBeVisible();
	await expect(list).toBeHidden();
	await replay.getByRole('button', { name: 'Back to the steps' }).click();
	await expect(list).toBeVisible();
	await shot(page, info, 'replay-narrow-list-light.png');
	await list
		.getByRole('option', { name: /Edited index.html/ })
		.last()
		.click();
	await expect(list).toBeHidden();
	await expect(replay.getByText('Splits that add up')).toBeVisible();
	const wide = await replay.evaluate((el) => el.scrollWidth > el.clientWidth);
	expect(wide).toBe(false);
	await shot(page, info, 'replay-narrow-step-light.png');
	await replay.getByRole('button', { name: 'Back to the steps' }).click();
	await expect(list).toBeFocused();
});

test('ten thousand steps stay quick', async ({ page }) => {
	const many = Array.from({ length: 10_000 }, (_, i) => [
		tool(`m${i}`, 'Bash', 'run', `echo ${i}`, at(10, 0)),
		result(`m${i}`, at(10, 0)),
	]).flat();
	const replay = await open(
		page,
		saved({}, { session_replay_page: pages({ ...PAGE, entries: many }) })
	);
	await expect(replay.getByText('10000 in all')).toBeVisible();
	const list = replay.getByRole('listbox');
	await list.press('End');
	await expect(replay.getByText('Step 10000 of 10000')).toBeVisible();
	expect(await list.getByRole('option').count()).toBeLessThan(60);
	// The row that was clicked leaves the page, and the keys still work.
	await list.getByRole('option', { name: 'echo 9995' }).click();
	await page.keyboard.press('Home');
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('ArrowDown');
	await expect(replay.getByText('Step 3 of 10000')).toBeVisible();
	const took = await list.evaluate(async (el) => {
		const began = performance.now();
		for (let i = 0; i < 40; i++) {
			el.scrollTop = i * 11_000;
			await new Promise((r) => requestAnimationFrame(r));
		}
		return performance.now() - began;
	});
	expect(took).toBeLessThan(4000);
});

test('the cost is what Claude noted where Ikenga heard none, and the higher one of two', async ({
	page,
}) => {
	const noted = pages({ ...PAGE, cost: 2.4 });
	const replay = await open(
		page,
		saved({}, { session_replay_page: noted, session_replay_cost: null })
	);
	const summary = replay.getByRole('region', { name: 'Summary' });
	await expect(summary).toContainText('$2.40');
	await replay.getByRole('tab', { name: 'Terminal' }).click();
	await setMockResponse(page, 'session_replay_cost', 3.1);
	await page.getByRole('button', { name: 'Replay', exact: true }).click();
	await expect(summary).toContainText('$3.10');
});

test('a terminal that isn’t Claude’s has no replay', async ({ page }) => {
	const codex = { spec: { cwd: ROOT, cmd: ['codex'], wrap: { engine: 'codex' } } };
	await page.emulateMedia({ colorScheme: 'dark' });
	await installTauriMock(page, { responses: saved(codex) });
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await expect(page.getByRole('button', { name: 'Toggle files changed' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Replay', exact: true })).toHaveCount(0);
});

const RECORD = `/home/ada/.claude/projects/-home-ada-site/${SESSION}.jsonl`;
const IN_WSL = {
	spec: {
		cwd: ROOT,
		cmd: ['claude'],
		wrap: { engine: 'claude', shellTarget: 'wsl', wslDistro: 'Ubuntu' },
	},
	lastClaudeSessionId: null,
	claudeRecord: {
		session: SESSION,
		path: RECORD,
		cwd: ROOT,
		wsl: true,
		distro: 'Ubuntu',
		ended: true,
	},
};

test('one in WSL is asked for there, and where it can’t be the reason is said', async ({
	page,
}, info) => {
	const slow = { ...NONE, status: 'slow', next: 0, size: 0 };
	const replay = await open(page, saved(IN_WSL, { session_replay_page: slow }));
	await expect(replay.getByText('WSL didn’t answer in time')).toBeVisible();
	await shot(page, info, 'replay-wsl-slow-dark.png');
	await setMockResponse(page, 'session_replay_page', pages());
	await replay.getByRole('button', { name: 'Try again' }).click();
	await expect(replay.getByRole('listbox').getByRole('option')).toHaveCount(7);
	await expect(replay.getByRole('heading', { level: 1 })).toContainText('10:59 AM to 11:40 AM');
	const asked = (await invokedCommands(page)).filter((c) =>
		['session_replay_page', 'session_replay_step'].includes(c.cmd)
	);
	expect(asked.length).toBeGreaterThan(1);
	for (const c of asked) expect(c.args.wsl).toEqual({ distro: 'Ubuntu', record: RECORD });
	for (const [status, words] of [
		['noDistro', '“Ubuntu” isn’t in WSL any more'],
		['noWsl', 'WSL isn’t there any more'],
		['noFolder', 'Claude’s folder isn’t there any more'],
		['wslFailed', 'WSL couldn’t be asked'],
	] as const) {
		await replay.getByRole('tab', { name: 'Terminal' }).click();
		await setMockResponse(page, 'session_replay_page', { ...slow, status });
		await page.getByRole('button', { name: 'Replay', exact: true }).click();
		await expect(replay.getByRole('heading', { name: words })).toBeVisible();
	}
});

test('a session that begins in WSL is known as soon as its hook says so', async ({ page }) => {
	const running = {
		...IN_WSL,
		claudeRecord: undefined,
		status: 'running',
		wasRunning: true,
		mode: 'persistent',
		ptyId: 'pty-e2e-1',
		exitCode: null,
	};
	const replay = await open(page, saved(running));
	await expect(replay.getByRole('heading', { name: 'Nothing yet' })).toBeVisible();
	const place = {
		terminal: 'e2e-term-1',
		session: SESSION,
		record: RECORD,
		cwd: ROOT,
		distro: 'Ubuntu',
		wsl: true,
	};
	await emitHostEvent(page, 'hooks://place', { ...place, event: 'SessionStart' });
	await expect(replay.getByRole('listbox').getByRole('option')).toHaveCount(7);
	await expect(replay.getByText('Running')).toBeVisible();
	await emitHostEvent(page, 'hooks://place', { ...place, event: 'SessionEnd' });
	await expect(replay.getByText('Ended')).toBeVisible();
});

test('it says that WSL starts', async ({ page }, info) => {
	const never = { __pending: true };
	const replay = await open(page, saved(IN_WSL, { session_replay_page: never }));
	await expect(replay.getByText('Starting WSL…')).toBeVisible();
	await shot(page, info, 'replay-wsl-starting-dark.png');
});

for (const [what, tab, words] of [
	[
		'in WSL that nobody knows the place of',
		{ ...IN_WSL, claudeRecord: undefined },
		/Sessions in WSL that began before/,
	],
	['whose session isn’t known', { lastClaudeSessionId: null }, /there is no record to show/],
] as const) {
	test(`one ${what} says so, and nothing is asked`, async ({ page }) => {
		const replay = await open(page, saved(tab));
		await expect(replay.getByText(words)).toBeVisible();
		const asked = (await invokedCommands(page)).filter((c) => c.cmd.startsWith('session_replay'));
		expect(asked).toEqual([]);
	});
}

test('resuming goes back to the terminal', async ({ page }) => {
	const replay = await open(page, saved({}));
	await replay.getByRole('button', { name: 'Resume' }).click();
	await expect(replay).toHaveCount(0);
	await expect
		.poll(async () => (await invokedCommands(page)).filter((c) => c.cmd === 'pty_spawn').length)
		.toBe(1);
});
