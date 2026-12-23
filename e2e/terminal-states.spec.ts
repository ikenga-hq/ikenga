// What a terminal pane says when there is no process in it (D: "Terminal pane,
// six states"). The words and the choice between them: `single-terminal.resume.test.tsx`.

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import {
	installTauriMock,
	invokedCommands,
	MOCK_SEAT_PROJECT,
	type MockResponses,
	seatResponses,
	seatTerminalResponses,
} from './fixtures/tauri-mock';

const NOW = Date.now();
type Mode = 'dark' | 'light';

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

/** One saved terminal, as the last run of the app left it. */
function saved(tab: object): MockResponses {
	const row = {
		id: 'e2e-term-1',
		title: 'codex',
		spec: { cwd: MOCK_SEAT_PROJECT.root_path, cmd: ['codex'], wrap: { engine: 'codex' } },
		ptyId: null,
		mode: 'ephemeral',
		status: 'exited',
		wasRunning: false,
		exitCode: 0,
		createdAt: NOW,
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
	};
}

async function open(page: Page, responses: MockResponses, mode: Mode = 'dark') {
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
	await expect(page.getByRole('main')).toBeVisible({ timeout: 60_000 });
}
async function shot(page: Page, info: TestInfo, name: string) {
	const dir = process.env.CHANGES_SCREENSHOT_DIR;
	await page.screenshot({ path: dir ? path.join(dir, name) : info.outputPath(name) });
}
const spawned = async (page: Page) =>
	(await invokedCommands(page)).filter((c) => c.cmd === 'pty_spawn');

for (const mode of ['dark', 'light'] as const) {
	test(`after a restart (${mode})`, async ({ page }, info) => {
		await open(page, saved({ wasRunning: true, lastClaudeSessionId: 'c1' }), mode);
		const main = page.getByRole('main');
		await expect(main).toContainText('Ikenga started again today');
		await expect(main).toContainText('still knows the conversation');
		await shot(page, info, `terminal-restart-${mode}.png`);
		expect(await spawned(page)).toEqual([]);
		await main.getByRole('button', { name: /^Resume / }).click();
		await expect.poll(async () => (await spawned(page)).length).toBe(1);
		expect(JSON.stringify((await spawned(page))[0]?.args)).toContain('c1');
	});
}

test('ended', async ({ page }, info) => {
	const responses = saved({ exitCode: 0, endedAt: NOW - 60_000 });
	await open(page, responses);
	await expect(page.getByRole('main')).toContainText(/Finished normally (today|yesterday), /);
	await shot(page, info, 'terminal-ended.png');
	await page
		.getByRole('main')
		.getByRole('button', { name: /^Start .* again$/ })
		.click();
	await expect.poll(async () => (await spawned(page)).length).toBe(1);
});

test('couldn’t start, and where to set it up', async ({ page }, info) => {
	await open(page, {
		...saved({ exitCode: 0 }),
		pty_spawn: { __error: 'No such file or directory (os error 2)' },
	});
	const main = page.getByRole('main');
	await main.getByRole('button', { name: /^Start .* again$/ }).click();
	const said = main.getByRole('alert').filter({ hasText: 'Couldn’t start' });
	await expect(said).toContainText('codex isn’t installed');
	await shot(page, info, 'terminal-missing.png');
	await said.getByRole('button', { name: 'Set up Codex' }).click();
	await expect(page.getByRole('heading', { name: 'Engines' }).first()).toBeVisible();
});
