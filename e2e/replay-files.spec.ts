// Replay: the file a step names, opened and compared with what is there now. Nothing looks at a
// file before a person asks for it.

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

const SESSION = '11111111-2222-4333-8444-555555555555';
const ROOT = MOCK_SEAT_PROJECT.root_path;
const at = '2026-01-01T11:00:00.000Z';
const HTML = `${ROOT}/site/index.html`;
const edit = (id: string, off: number, target: string) => [
	{ kind: 'tool', id, name: 'Edit', act: 'edit', target, note: '', off, part: 0, at },
	{
		kind: 'result',
		id,
		ok: true,
		denied: false,
		exit: null,
		added: 1,
		removed: 1,
		files: 0,
		why: '',
		off: off + 50,
		part: 0,
		at,
	},
];
const steps = (entries: object[]) => ({
	status: 'ok',
	entries,
	next: 1000,
	size: 1000,
	restarted: false,
	beginsLater: false,
	keptDays: 30,
});
const none = { text: '', from: 0, all: 0 };
const detail = (file: string) => ({
	text: none,
	input: none,
	output: none,
	errors: none,
	firstLine: null,
	files: [
		{
			path: file,
			clipped: false,
			hunks: [
				{ oldStart: 2, newStart: 2, lines: ['-<h2>Splits</h2>', '+<h2>Splits that add up</h2>'] },
			],
		},
	],
	moreFiles: 0,
	pictures: 0,
});
const WAS = '<main>\n<h2>Splits that add up</h2>\n<p>See what each split is owed.</p>\n</main>\n';
const NOW =
	'<main>\n<h2>Splits that add up</h2>\n<p>See what each is owed, to the cent.</p>\n</main>\n';
const read = (text: string) => ({ bytes: [...Buffer.from(text)], mime: 'text/plain', print: 'p' });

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

function saved(file: string, more: MockResponses = {}, tab: object = {}): MockResponses {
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
		fs_stat: { size: 100, isDir: false, modifiedMs: 0, mime: 'text/html' },
		fs_read: read(NOW),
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
		session_replay_page: {
			__byArg: {
				key: 'from',
				values: { '0': steps([...edit('a', 100, file), ...edit('b', 200, file)]) },
				fallback: steps([]),
			},
		},
		session_replay_step: detail(file),
		session_replay_search: { lines: [], next: 1000, size: 1000 },
		session_replay_after: [{ path: file, whole: WAS, parts: [] }],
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
	await replay.getByRole('listbox').getByRole('option').first().click();
	return replay;
}

const shot = (page: Page, info: TestInfo, name: string) => {
	const dir = process.env.REPLAY_SCREENSHOT_DIR;
	return page.screenshot({ path: dir ? path.join(dir, name) : info.outputPath(name) });
};
const readsOf = async (page: Page) =>
	(await invokedCommands(page)).filter((c) => c.cmd === 'fs_read').map((c) => c.args.path);

for (const mode of ['dark', 'light'] as const) {
	test(`compares what an edit left with what is there now (${mode})`, async ({ page }, info) => {
		const replay = await open(page, saved(HTML), mode);
		const button = replay.getByRole('button', { name: 'Compare with now' });
		await expect(button).toBeVisible();
		expect(await readsOf(page)).toEqual([]);

		await button.click();
		const now = replay.getByRole('region', { name: 'Compared with now' });
		await expect(now.getByRole('heading', { name: 'It’s different now' })).toBeVisible();
		await expect(now).toContainText('Lines since this step: 1 added, 1 removed.');
		await expect(now).toContainText('A later step here changed this file again.');
		await expect(now).toContainText('to the cent');
		expect(await readsOf(page)).toEqual([HTML]);
		await shot(page, info, `replay-compare-${mode}.png`);

		await setMockResponse(page, 'fs_read', read(WAS.replace(/\n/g, '\r\n')));
		await now.getByRole('button', { name: 'Look again' }).click();
		await expect(now.getByRole('heading', { name: /still as this step left it/ })).toBeVisible();
	});
}

test('says so where only a part of the file is known', async ({ page }, info) => {
	const parts = [{ was: '<h2>Splits</h2>', is: '<h2>Splits that add up</h2>' }];
	const replay = await open(
		page,
		saved(HTML, { session_replay_after: [{ path: HTML, whole: null, parts }] })
	);
	await replay.getByRole('button', { name: 'Compare with now' }).click();
	const now = replay.getByRole('region', { name: 'Compared with now' });
	await expect(now.getByRole('heading', { name: 'What it wrote is still there' })).toBeVisible();
	await expect(now.getByRole('heading', { name: 'Still there, at line 2' })).toBeVisible();
	await shot(page, info, 'replay-compare-part-dark.png');
});

test('opens the file beside it', async ({ page }) => {
	const replay = await open(page, saved(HTML));
	await replay.getByRole('button', { name: 'Open the file' }).click();
	const address = page.getByRole('textbox', { name: 'Address' });
	await expect(address).toHaveValue(HTML);
	// It splits the pane, which draws this one anew. Nothing of where one was is lost.
	await expect(replay.getByText('Step 1 of 2')).toBeVisible();
	await replay.getByRole('tab', { name: 'Terminal' }).click();
	await page.getByRole('button', { name: 'Replay', exact: true }).click();
	await expect(replay.getByRole('region', { name: 'Summary' })).toBeVisible();
});

test('a file elsewhere has no button, and nothing asks for it', async ({ page }) => {
	const replay = await open(page, saved('/etc/passwd'));
	await expect(replay.getByText(/outside this session’s folder/)).toBeVisible();
	await expect(replay.getByRole('button', { name: 'Open the file' })).toHaveCount(0);
	const asked = JSON.stringify(
		(await invokedCommands(page)).filter((c) => c.cmd.startsWith('fs_')).map((c) => c.args)
	);
	expect(asked).not.toContain('passwd');
});

test('one inside WSL is read through its own share', async ({ page }) => {
	const record = `/home/ada/.claude/projects/-home-ada-site/${SESSION}.jsonl`;
	const tab = {
		spec: { cwd: null, cmd: ['wsl.exe'], wrap: { engine: 'claude' } },
		claudeRecord: {
			session: SESSION,
			path: record,
			cwd: '/home/ada/site',
			wsl: true,
			distro: 'Ubuntu',
			ended: true,
		},
	};
	const replay = await open(page, saved('/home/ada/site/index.html', {}, tab));
	await replay.getByRole('button', { name: 'Compare with now' }).click();
	await expect(replay.getByRole('heading', { name: 'It’s different now' })).toBeVisible();
	expect(await readsOf(page)).toEqual(['\\\\wsl.localhost\\Ubuntu\\home\\ada\\site\\index.html']);
	const after = (await invokedCommands(page)).find((c) => c.cmd === 'session_replay_after');
	expect(after?.args).toEqual({
		sessionId: SESSION,
		off: 100,
		part: 0,
		result: 150,
		wsl: { distro: 'Ubuntu', record },
		agent: null,
	});
});

test('a file in the summary leads to its steps, and Show all back to all of them', async ({
	page,
}, info) => {
	const other = `${ROOT}/site/proof.css`;
	const entries = [...edit('a', 100, HTML), ...edit('b', 200, other), ...edit('c', 300, HTML)];
	const replay = await open(
		page,
		saved(HTML, {
			session_replay_page: {
				__byArg: { key: 'from', values: { '0': steps(entries) }, fallback: steps([]) },
			},
			session_replay_cost: null,
		})
	);
	const list = replay.getByRole('listbox').getByRole('option');
	await replay.getByRole('button', { name: 'Summary', exact: true }).click();
	const summary = replay.getByRole('region', { name: 'Summary' });
	// Not known is never shown as nothing.
	await expect(summary).toContainText('Not known');
	await expect(summary).not.toContainText('$0');
	await summary.getByRole('button', { name: 'site/proof.css' }).click();
	await expect(list).toHaveCount(1);
	await expect(replay.getByText('Only steps about site/proof.css')).toBeVisible();
	await shot(page, info, 'replay-one-file-dark.png');
	await replay.getByRole('button', { name: 'Show all' }).click();
	await expect(list).toHaveCount(3);
	await summary.getByRole('button', { name: /Edited proof\.css/ }).click();
	await expect(replay.getByText('Step 2 of 3')).toBeVisible();
	await replay.getByRole('button', { name: 'Summary', exact: true }).click();
	await summary.getByRole('button', { name: 'See all changes' }).click();
	await expect(replay).toHaveCount(0);
	await expect(page.getByRole('tab', { selected: true, name: /@review/ })).toHaveCount(0);
	// Its tab is still there, and so is where one was.
	await page.getByRole('tab', { name: /@review/ }).click();
	await expect(summary).toBeVisible();
});

test('a very large file is not read to be compared', async ({ page }) => {
	const size = 3_000_000_000;
	const large = { size, isDir: false, modifiedMs: 0, mime: 'text/plain' };
	const replay = await open(page, saved(HTML, { fs_stat: large }));
	await replay.getByRole('button', { name: 'Compare with now' }).click();
	await expect(replay.getByRole('heading', { name: 'It can’t be compared' })).toBeVisible();
	expect(await readsOf(page)).toEqual([]);
});
