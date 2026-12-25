// The Changes tab against a mocked host: its drawing, its eight states, what
// each press asks the host for, and the sidebar's "Changed". What the host does
// with it is tested in Rust, on real repositories
// (`src-tauri/src/server/shared/changes/tests.rs`).

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import {
	changes,
	FULL,
	HEAD,
	LEAD,
	LONG,
	MIGRATION,
	ROUND,
	ROUND_DETAIL,
	STATUS,
	TEST,
} from './fixtures/changes';
import { installRemoteMock } from './fixtures/remote-mock';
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

const HOST: MockResponses = {
	...seatResponses(),
	...seatTerminalResponses(),
	chi_list: [],
	project_artifacts_walk: [],
	notifications_list: [],
	git_status: null,
	changes_view: FULL,
	changes_file: {
		__byArg: { key: 'path', values: { [ROUND.path]: ROUND_DETAIL }, fallback: null },
	},
	changes_copies: [],
	changes_commits_since: null,
};
const NEW = 'c03b7aa'.padEnd(40, '0');
const MINE = '5e81c0d'.padEnd(40, '0');

async function look(page: Page, mode: 'dark' | 'light') {
	await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi']));
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
	}, mode);
}

const tab = (page: Page) => page.getByRole('region', { name: 'Changes', exact: true });
const row = (page: Page, name: string, who?: string) =>
	(who ? page.getByRole('region', { name: `Changed files, ${who}` }) : tab(page)).locator(
		`[data-change-row$="${name}"]`
	);

/** The tab as the app opens it, from the new-tab menu's list of pages. */
async function boot(page: Page, more: MockResponses = {}, mode: 'dark' | 'light' = 'dark') {
	await look(page, mode);
	await installTauriMock(page, { responses: { ...HOST, ...more } });
	await page.goto('/changes', { waitUntil: 'domcontentloaded' });
	await expect(tab(page)).toBeVisible({ timeout: 60_000 });
}

async function sent(page: Page, cmd: string) {
	return (await invokedCommands(page)).filter((c) => c.cmd === cmd).map((c) => c.args as any);
}

async function shot(page: Page, testInfo: TestInfo, name: string) {
	const dir = process.env.CHANGES_SCREENSHOT_DIR;
	await page.screenshot({ path: dir ? path.join(dir, name) : testInfo.outputPath(name) });
}

const works = (page: Page, terminal: string) =>
	emitHostEvent(page, 'hooks://event', {
		ikenga_terminal_id: terminal,
		hook_event_name: 'UserPromptSubmit',
		prompt: 'Carry on',
	});

for (const mode of ['dark', 'light'] as const) {
	test(`drawn as the board (${mode})`, async ({ page }, testInfo) => {
		await boot(page, {}, mode);
		await expect(row(page, 'round.ts', '@lead')).toContainText('+9 −3');
		await row(page, 'round.ts', '@lead').getByRole('button').click();
		await expect(page.getByText('Lines 9 to 12')).toBeVisible();
		await page.getByLabel('Message').fill('Settle splits by largest remainder');
		await shot(page, testInfo, `changes-${mode}.png`);
	});
}

test('groups by who reported it, and says so where nobody did', async ({ page }) => {
	await boot(page);
	await expect(tab(page)).toContainText('fix/split-rounding');
	await expect(tab(page)).toContainText('5 files changed, 4 in the next commit');
	// One file, two groups, each with its own lines.
	await expect(row(page, 'round.ts', '@lead')).toContainText('+9 −3');
	await expect(row(page, 'round.ts', 'Not known')).toContainText('+2');
	await expect(tab(page).getByText('You', { exact: true })).toHaveCount(0);
	const part = page.getByRole('region', { name: 'Lines 3 to 4', exact: true });
	await row(page, 'round.ts', '@lead').getByRole('button').click();
	await expect(part).toContainText('not known who');
	await expect(part).toContainText('Left out');
	await expect(page.getByRole('region', { name: 'Lines 9 to 12', exact: true })).toContainText(
		'by @lead'
	);
});

test('a tick asks for exactly those lines, as they were shown', async ({ page }) => {
	await boot(page);
	const on = changes([MIGRATION, { ...ROUND, tick: 'in' }, LONG, TEST, STATUS]);
	await setMockResponse(page, 'changes_stage', { view: on });
	await row(page, 'round.ts', 'Not known').getByRole('checkbox').click();
	await expect.poll(() => sent(page, 'changes_stage')).toHaveLength(1);
	expect((await sent(page, 'changes_stage'))[0]).toEqual({
		root: MOCK_SEAT_PROJECT.root_path,
		items: [{ path: ROUND.path, seen: ROUND.seen, parts: ['p1'] }],
		on: true,
	});
	// The group's own tick, and everything at once.
	await page.getByRole('checkbox', { name: 'Everything @review changed' }).click();
	await expect.poll(() => sent(page, 'changes_stage')).toHaveLength(2);
	expect((await sent(page, 'changes_stage'))[1]).toMatchObject({
		items: [{ path: LONG.path }, { path: TEST.path }],
		on: false,
	});
	await page.getByRole('button', { name: 'Tick everything' }).click();
	await expect.poll(() => sent(page, 'changes_stage')).toHaveLength(3);
	expect((await sent(page, 'changes_stage'))[2].items).toHaveLength(5);
});

test('works from the keyboard alone', async ({ page }) => {
	await boot(page);
	await setMockResponse(page, 'changes_stage', { view: FULL });
	const first = row(page, 'round.ts', '@lead');
	await tab(page).locator('[data-row-main][tabindex="0"]').focus();
	await page.keyboard.press('Home');
	await expect(row(page, '0042_split_remainder.sql').getByRole('button')).not.toBeFocused();
	// Rows are one stop; arrows go between them, across groups.
	const focused = () =>
		page.evaluate(() =>
			document.activeElement?.closest('[data-change-row]')?.getAttribute('data-change-row')
		);
	const names = new Set<string>();
	for (let i = 0; i < 6; i++) {
		names.add(`${await focused()}`);
		await page.keyboard.press('ArrowDown');
	}
	expect(names.size).toBe(5);
	await first.getByRole('button').focus();
	await page.keyboard.press('Space');
	await expect.poll(() => sent(page, 'changes_stage')).toHaveLength(1);
	expect((await sent(page, 'changes_stage'))[0].items[0].parts).toEqual(['p2', 'p3']);
	await page.keyboard.press('Enter');
	await expect(page.getByText('Lines 9 to 12')).toBeVisible();
	await setMockResponse(page, 'changes_commit', { view: FULL });
	await page.getByLabel('Message').fill('Words');
	await page.keyboard.press('Control+Enter');
	await expect.poll(() => sent(page, 'changes_commit')).toHaveLength(1);
});

test('committed: names what was seen, says what happened, and can be undone', async ({
	page,
}, testInfo) => {
	await boot(page);
	const commit = page.getByRole('button', { name: 'Commit 4 files' });
	await expect(commit).toHaveAttribute('aria-disabled', 'true');
	await expect(tab(page)).toContainText('Write a message.');
	await page.getByLabel('Message').fill('Settle splits by largest remainder');
	await expect(tab(page)).toContainText(
		'To fix/split-rounding, on this computer. Nothing is pushed.'
	);
	const progress = {
		id: 'run-1',
		state: 'running',
		reason: null,
		output: 'bun run lint\n',
		seconds: 3,
		quiet: 0,
		lock: null,
		oid: null,
		files: 4,
		changedByHook: [],
		message: 'm',
	};
	const running = { ...FULL, committing: 'run-1' };
	await setMockResponse(page, 'changes_commit_progress', progress);
	await setMockResponse(page, 'changes_view', running);
	await setMockResponse(page, 'changes_commit', { view: running });
	await commit.click();
	await expect(tab(page)).toContainText('Running the project’s checks…');
	await expect(page.getByRole('region', { name: 'What the checks printed' })).toContainText(
		'bun run lint'
	);
	expect((await sent(page, 'changes_commit'))[0].request).toEqual({
		message: 'Settle splits by largest remainder',
		head: HEAD,
		branch: 'fix/split-rounding',
		staged: FULL.staged,
		files: [MIGRATION, ROUND, LONG, TEST].map((f) => ({ path: f.path, seen: f.seen })),
	});
	const asking = tab(page).getByText('A program may be asking something');
	await expect(asking).toHaveCount(0);
	await setMockResponse(page, 'changes_commit_progress', { ...progress, quiet: 24, seconds: 27 });
	await expect(asking).toBeVisible();
	await shot(page, testInfo, 'changes-commit-quiet.png');
	await setMockResponse(page, 'changes_commit_progress', progress);
	await expect(asking).toHaveCount(0);
	await page.getByRole('button', { name: 'Stop', exact: true }).click();
	await expect.poll(() => sent(page, 'changes_commit_stop')).toHaveLength(1);

	const after = changes(
		[
			{ ...ROUND, seen: 'later', tick: 'out', added: 2, removed: 0, parts: [ROUND.parts[0]!] },
			STATUS,
		],
		{ head: MINE }
	);
	await setMockResponse(page, 'changes_view', after);
	await setMockResponse(page, 'changes_commit_progress', {
		...progress,
		state: 'committed',
		oid: MINE,
	});
	await expect(page.getByText('Committed 4 files as 5e81c0d')).toBeVisible();
	await expect(tab(page)).toContainText('2 files changed');
	await expect(page.getByLabel('Message')).toHaveValue('');
	// Our own commit is not "someone committed first".
	await expect(page.getByText('just committed')).toHaveCount(0);
	await shot(page, testInfo, 'changes-committed.png');

	await setMockResponse(page, 'changes_undo_commit', {
		view: FULL,
		message: 'Settle splits by largest remainder',
	});
	await setMockResponse(page, 'changes_view', FULL);
	await page.getByRole('button', { name: 'Undo' }).click();
	await expect(page.getByLabel('Message')).toHaveValue('Settle splits by largest remainder');
	expect((await sent(page, 'changes_undo_commit'))[0].oid).toBe(MINE);
});

test('reverted one file: at once, with a copy and Undo', async ({ page }, testInfo) => {
	await boot(page);
	await row(page, 'round.test.ts', '@review').first().getByRole('button').click();
	const rest = changes([MIGRATION, ROUND, LONG, STATUS]);
	await setMockResponse(page, 'changes_revert', { view: rest, copy: 'copy-1' });
	await setMockResponse(page, 'changes_view', rest);
	await setMockResponse(page, 'changes_restore', { view: FULL });
	await page.locator(`[data-change-row="${TEST.path}"]`).getByRole('button').click();
	await page.getByRole('button', { name: 'Revert file' }).click();
	await expect(page.getByText('Reverted round.test.ts. A copy is in Saved copies.')).toBeVisible();
	expect((await sent(page, 'changes_revert'))[0].items).toEqual([
		{ path: TEST.path, seen: TEST.seen },
	]);
	await shot(page, testInfo, 'changes-reverted.png');
	await page.getByRole('button', { name: 'Undo' }).click();
	await expect.poll(() => sent(page, 'changes_restore')).toHaveLength(1);
	expect((await sent(page, 'changes_restore'))[0].copy).toBe('copy-1');
	await expect(page.getByText('Put back.')).toBeVisible();
});

test('reverting all of a session’s work asks first, and Cancel has focus', async ({
	page,
}, testInfo) => {
	await boot(page);
	await emitHostEvent(page, 'hooks://event', {
		ikenga_terminal_id: LEAD.id,
		hook_event_name: 'Stop',
	});
	await page.getByRole('button', { name: 'More for @lead' }).click();
	await page.getByRole('menuitem', { name: 'Revert all…' }).click();
	const dialog = page.getByRole('dialog', { name: 'Revert everything @lead changed?' });
	await expect(dialog).toContainText('2 files go back to the last commit');
	await expect(dialog).toContainText('0042_split_remainder.sql, removed');
	await expect(dialog).toContainText('Other changes in round.ts stay.');
	await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
	await shot(page, testInfo, 'changes-revert-all.png');
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);
	expect(await sent(page, 'changes_revert')).toHaveLength(0);

	await page.getByRole('button', { name: 'More for @lead' }).click();
	await page.getByRole('menuitem', { name: 'Revert all…' }).click();
	await setMockResponse(page, 'changes_revert', { view: FULL, copy: 'c' });
	await dialog.getByRole('button', { name: 'Revert 2 files' }).click();
	await expect.poll(() => sent(page, 'changes_revert')).toHaveLength(1);
	expect((await sent(page, 'changes_revert'))[0].items).toEqual([
		{ path: MIGRATION.path, seen: MIGRATION.seen },
		{ path: ROUND.path, seen: ROUND.seen, parts: ['p2', 'p3'] },
	]);
});

test('reverting while an agent works stops it first', async ({ page }, testInfo) => {
	await boot(page);
	await works(page, LEAD.id);
	await expect(page.getByRole('region', { name: 'Changed files, @lead' })).toContainText(
		'still changing'
	);
	await row(page, '0042_split_remainder.sql').getByRole('button').click();
	await page.getByRole('button', { name: 'Revert file' }).click();
	const dialog = page.getByRole('dialog', {
		name: '@lead is still changing 0042_split_remainder.sql',
	});
	await expect(dialog).toContainText('Stop @lead first to be sure.');
	await shot(page, testInfo, 'changes-revert-working.png');
	await setMockResponse(page, 'changes_revert', { view: FULL, copy: 'c' });
	await dialog.getByRole('button', { name: 'Stop and revert' }).click();
	await expect.poll(() => sent(page, 'changes_revert')).toHaveLength(1);
	const calls = await invokedCommands(page);
	const esc = calls.findIndex(
		(c) => c.cmd === 'pty_write' && JSON.stringify(c.args).includes('\\u001b')
	);
	expect(esc).toBeGreaterThan(-1);
	expect(esc).toBeLessThan(calls.findIndex((c) => c.cmd === 'changes_revert'));
});

test('a failed check keeps ticks and words, and can be handed to the session', async ({
	page,
}, testInfo) => {
	const failed = {
		id: 'run-1',
		state: 'failed',
		reason: 'check',
		output: 'bun run lint\nround.ts:19  ‘order’ isn’t defined\n',
		seconds: 4,
		oid: null,
		files: 4,
		changedByHook: [],
		message: 'm',
	};
	await boot(page, { changes_commit_progress: failed });
	await page.getByLabel('Message').fill('Settle splits');
	await setMockResponse(page, 'changes_commit', { view: { ...FULL, committing: 'run-1' } });
	await page.getByRole('button', { name: 'Commit 4 files' }).click();
	const alert = page.getByRole('alert').filter({ hasText: 'Nothing was committed' });
	await expect(alert).toContainText(
		'The project’s own check failed. Your ticks and message are kept.'
	);
	await expect(page.getByRole('region', { name: 'What the checks printed' })).toContainText(
		'round.ts:19'
	);
	await expect(page.getByLabel('Message')).toHaveValue('Settle splits');
	await shot(page, testInfo, 'changes-check-failed.png');
	await alert.getByRole('button', { name: 'Ask @lead to fix it' }).click();
	await expect(page.getByText('Asked @lead to fix it')).toBeVisible();
	const said = (await invokedCommands(page)).filter((c) => c.cmd === 'terminal_say');
	expect(JSON.stringify(said.at(-1)?.args)).toContain('round.ts:19');
});

test('an agent committed first: says which files went, and shows the commit', async ({
	page,
}, testInfo) => {
	await boot(page, {
		changes_commits_since: [
			{
				oid: NEW,
				subject: 'Test the rounding',
				author: 'Ned',
				at: Date.now(),
				files: [TEST.path, LONG.path],
			},
		],
		changes_show_commit: {
			oid: NEW,
			message: 'Test the rounding',
			author: 'Ned',
			at: Date.now(),
			files: [
				{
					path: TEST.path,
					kind: 'edited',
					added: 1,
					removed: 0,
					rows: [{ mark: '+', n: 41, text: 'it()' }],
				},
			],
			clipped: false,
		},
	});
	await expect(tab(page)).toContainText('5 files changed');
	await setMockResponse(page, 'changes_view', changes([MIGRATION, ROUND, STATUS], { head: NEW }));
	const note = page
		.getByRole('alert')
		.filter({ hasText: '2 files from this list were just committed' });
	await expect(note).toBeVisible();
	await expect(note).toContainText('c03b7aa');
	await shot(page, testInfo, 'changes-agent-committed.png');
	await note.getByRole('button', { name: 'See that commit' }).click();
	await expect(tab(page)).toContainText('Commit c03b7aa');
	await expect(page.getByRole('region', { name: TEST.path, exact: true })).toContainText('it()');
});

test('the status bar leads here', async ({ page }) => {
	await boot(page, {
		git_status: {
			branch: 'main',
			detached: false,
			modified: 3,
			staged: [],
			unstaged: [],
			untracked: [],
			conflicted: [],
		},
	});
	await page.getByRole('main').getByRole('textbox').first().waitFor();
	await page.evaluate(() => history.pushState(null, '', '/todos'));
	await page.getByRole('button', { name: '3 modified — show changes' }).click();
	await expect(tab(page)).toBeVisible();
});

test('something moved: nothing is done, and it says why', async ({ page }) => {
	await boot(page);
	await setMockResponse(page, 'changes_stage', {
		refused: {
			code: 'changed',
			message: 'STATUS.md changed since you looked. Nothing was done.',
			path: 'STATUS.md',
		},
		view: FULL,
	});
	await row(page, 'STATUS.md').getByRole('checkbox').click();
	await expect(tab(page).getByRole('alert')).toContainText('STATUS.md changed since you looked.');
});

test('nothing to commit, no git, part of a larger project, and a failed read', async ({
	page,
}, testInfo) => {
	await boot(page, { changes_view: changes([]) });
	await expect(tab(page)).toContainText('Nothing to commit');
	await expect(tab(page)).toContainText('No files changed');
	await shot(page, testInfo, 'changes-empty.png');

	await setMockResponse(page, 'changes_view', { ...changes([]), state: 'untracked', branch: null });
	await expect(tab(page)).toContainText('This folder isn’t tracked by git');
	await shot(page, testInfo, 'changes-no-git.png');
	await setMockResponse(page, 'changes_start_tracking', { view: changes([]) });
	await page.getByRole('button', { name: 'Start tracking it' }).click();
	await expect.poll(() => sent(page, 'changes_start_tracking')).toHaveLength(1);

	await setMockResponse(page, 'changes_view', { ...changes([]), state: 'inside', branch: null });
	await expect(tab(page)).toContainText('part of a larger git project');
	await expect(page.getByRole('button', { name: 'Start tracking it' })).toHaveCount(0);

	await setMockResponse(page, 'changes_view', {
		...changes([]),
		state: 'unsupported',
		branch: null,
	});
	await expect(tab(page)).toContainText('Changes doesn’t work in this folder yet');
	await setMockResponse(page, 'changes_view', { ...changes([]), state: 'noGit', branch: null });
	await expect(tab(page)).toContainText('Git isn’t installed on this computer');
	await setMockResponse(page, 'changes_view', FULL);
	await page.getByRole('button', { name: 'Look again' }).click();

	// A failed read is not an empty list: what was there stays, with its age.
	await setMockResponse(page, 'changes_view', FULL);
	await expect(tab(page)).toContainText('5 files changed');
	await setMockResponse(page, 'changes_view', { __error: 'git timed out' });
	await expect(tab(page).getByRole('alert')).toContainText('Couldn’t read git changes');
	await expect(tab(page).getByRole('alert')).toContainText('The last check was at');
	await expect(row(page, 'STATUS.md')).toBeVisible();
});

for (const mode of ['dark', 'light'] as const) {
	test(`where it can only be looked at, nothing else is offered (${mode})`, async ({
		page,
	}, testInfo) => {
		await boot(
			page,
			{
				changes_view: { ...FULL, lookOnly: 'windows', identity: false },
				changes_copies: [
					{
						id: 'c1',
						at: Date.now() - 60_000,
						why: 'swapped',
						who: [],
						files: ['page.html'],
						bytes: 120,
						restoredAt: null,
						until: Date.now() + 30 * 86_400_000,
					},
				],
			},
			mode
		);
		await expect(row(page, 'STATUS.md')).toBeVisible();
		await expect(tab(page)).toContainText('On Windows, Ikenga can only show changes for now.');
		await shot(page, testInfo, `changes-look-only-${mode}.png`);
		await expect(tab(page).getByRole('checkbox')).toHaveCount(0);
		for (const name of [/^Commit/, /^Revert/, /^Tick/, /^More for/]) {
			await expect(tab(page).getByRole('button', { name })).toHaveCount(0);
		}
		await expect(tab(page)).not.toContainText('Git doesn’t know your name');
		// Its lines are there, and a page from the studio can still be put back.
		await row(page, 'round.ts').locator('[data-row-main]').first().click();
		await expect(tab(page).getByRole('button', { name: /Revert|Tick/ })).toHaveCount(0);
		await page.getByRole('button', { name: 'Saved copies' }).click();
		await expect(page.getByRole('button', { name: /^Put back/ })).toBeVisible();

		await setMockResponse(page, 'changes_view', {
			...changes([]),
			state: 'untracked',
			branch: null,
			lookOnly: 'windows',
		});
		await expect(tab(page)).toContainText('run “git init” here in a terminal');
		await expect(page.getByRole('button', { name: 'Start tracking it' })).toHaveCount(0);
	});
}

test('a project that is never read says why, and offers no second try', async ({
	page,
}, testInfo) => {
	await boot(page, { changes_view: { __error: '`.git` points outside the readable roots' } });
	const why = 'Its git folder is outside the folders Ikenga may open';
	await expect(tab(page)).toContainText(why);
	await expect(tab(page).getByRole('button', { name: 'Try again' })).toHaveCount(0);
	// The same in the sidebar.
	await page.getByRole('tab', { name: 'Changed' }).click();
	const files = page.locator('[data-changed-files-why]');
	await expect(files).toContainText(why);
	await shot(page, testInfo, 'changes-never.png');
	await expect(files.getByRole('button')).toHaveCount(0);
});

for (const mode of ['dark', 'light'] as const) {
	test(`on Windows all but committing can be done (${mode})`, async ({ page }, testInfo) => {
		const files = FULL.files.map((f) => ({ ...f }));
		const link = files.find((f) => f.path.endsWith('STATUS.md'));
		if (link)
			Object.assign(link, { lock: 'link', byPart: false, parts: [], added: null, removed: null });
		const view = { ...FULL, files, noCommit: 'windows', identity: false };
		await boot(page, { changes_view: view }, mode);
		await expect(tab(page)).toContainText('On Windows, commit in a terminal for now.');
		await expect(tab(page)).not.toContainText('Git doesn’t know your name');
		await expect(tab(page).getByRole('button', { name: /^Commit/ })).toHaveCount(0);
		await expect(tab(page).getByRole('textbox', { name: 'Message' })).toHaveCount(0);
		await row(page, 'STATUS.md').locator('[data-row-main]').first().click();
		await expect(tab(page)).toContainText('A link. Stage or revert it in a terminal.');
		await shot(page, testInfo, `changes-windows-link-${mode}.png`);

		await page.getByRole('button', { name: 'More for @review' }).click();
		await page.getByRole('menuitem', { name: 'Revert all…' }).click();
		const ask = page.getByRole('dialog', { name: 'Revert everything @review changed?' });
		await expect(ask).toBeVisible();
		await shot(page, testInfo, `changes-windows-revert-${mode}.png`);
		await setMockResponse(page, 'changes_revert', {
			view,
			refused: {
				code: 'inUse',
				path: 'src/round.test.ts',
				message: 'src/round.test.ts is open in another program. Close it there, then try again.',
			},
		});
		await ask.getByRole('button', { name: /^Revert/ }).click();
		await expect(ask).toHaveCount(0);
		await expect(tab(page)).toContainText('is open in another program. Close it there');
		await shot(page, testInfo, `changes-windows-open-${mode}.png`);
	});
}

for (const mode of ['dark', 'light'] as const) {
	test(`a revert that broke off is offered to be put back (${mode})`, async ({
		page,
	}, testInfo) => {
		const interrupted = { id: 'e'.repeat(32), at: Date.now() - 60_000, files: ['src/round.ts'] };
		await boot(page, { changes_view: { ...FULL, interrupted } }, mode);
		const told = tab(page).getByRole('alert').filter({ hasText: 'A revert was interrupted' });
		await expect(told).toContainText('round.ts may be half written.');
		await shot(page, testInfo, `changes-interrupted-${mode}.png`);
		await setMockResponse(page, 'changes_leave_interrupted', { view: FULL });
		await setMockResponse(page, 'changes_restore', { view: FULL });
		await setMockResponse(page, 'changes_view', FULL);
		const [button, asked] =
			mode === 'dark'
				? (['Put back', 'changes_restore'] as const)
				: (['Leave as it is', 'changes_leave_interrupted'] as const);
		await told.getByRole('button', { name: button }).click();
		await expect.poll(() => sent(page, asked)).toHaveLength(1);
		expect((await sent(page, asked))[0].copy).toBe(interrupted.id);
		await expect(told).toHaveCount(0);
	});
}

test('says when a commit runs hooks', async ({ page }, testInfo) => {
	await boot(page, { changes_view: { ...FULL, hooks: true } });
	await page.getByLabel('Message').fill('Settle splits');
	await expect(tab(page)).toContainText('This project has hooks that run at a commit.');
	await shot(page, testInfo, 'changes-hooks.png');
});

test('a merge under way and a detached HEAD are explained', async ({ page }) => {
	await boot(page, { changes_view: { ...FULL, blocked: 'merge' } });
	await expect(tab(page).getByRole('alert')).toContainText('A merge is under way.');
	await expect(row(page, 'STATUS.md').getByRole('checkbox')).toBeDisabled();
	await setMockResponse(page, 'changes_view', { ...FULL, detached: true, branch: null });
	await expect(tab(page)).toContainText('You’re not on a branch, so a commit here could get lost.');
	await expect(row(page, 'STATUS.md').getByRole('checkbox')).toBeEnabled();
});

test('saved copies can be put back after the toast is gone', async ({ page }, testInfo) => {
	await boot(page, {
		changes_copies: [
			{
				id: 'c2',
				at: Date.now() - 60_000,
				why: 'revert',
				who: [LEAD],
				files: [TEST.path],
				bytes: 5_200,
				restoredAt: null,
				until: Date.now() - 60_000 + 60 * 86_400_000,
			},
			{
				id: 'c1',
				at: Date.now() - 57 * 86_400_000,
				why: 'staged',
				who: [],
				files: [ROUND.path],
				bytes: 3_400_000,
				restoredAt: Date.now(),
				until: Date.now() + 3 * 86_400_000,
			},
		],
	});
	await page.getByRole('button', { name: 'Saved copies' }).click();
	await expect(tab(page)).toContainText('changed by @lead');
	await expect(tab(page)).toContainText('Copies are deleted by themselves after 60 days.');
	await expect(tab(page)).toContainText(/3\.2 MB, will be deleted /);
	await page.getByRole('button', { name: 'Delete all…' }).click();
	await expect(page.getByRole('dialog', { name: 'Delete all 2 copies?' })).toBeVisible();
	await page.keyboard.press('Escape');
	await shot(page, testInfo, 'changes-copies.png');
	await setMockResponse(page, 'changes_restore', { view: FULL });
	await page.getByRole('button', { name: /^Put back 1 file/ }).click();
	await expect.poll(() => sent(page, 'changes_restore')).toHaveLength(1);
	expect((await sent(page, 'changes_restore'))[0].copy).toBe('c2');
	// Deleting asks first, and names what goes.
	await expect(tab(page)).toContainText('2, 3.2 MB in all');
	await page.getByRole('button', { name: 'Delete the copy of round.test.ts' }).click();
	const dialog = page.getByRole('dialog', { name: 'Delete the copy of 1 file?' });
	await expect(dialog).toContainText('It can’t be undone.');
	await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
	await page.keyboard.press('Escape');
	expect(await sent(page, 'changes_delete_copies')).toHaveLength(0);
	const left = {
		id: 'c2',
		at: Date.now(),
		why: 'revert',
		who: [],
		files: [TEST.path],
		bytes: 5_200,
		restoredAt: null,
		until: Date.now() + 59 * 86_400_000,
	};
	await setMockResponse(page, 'changes_delete_copies', [left]);
	await page.getByRole('button', { name: 'Delete those put back…' }).click();
	await page.getByRole('button', { name: 'Delete copy' }).click();
	await expect(tab(page)).toContainText('1, 5 KB in all');
	expect((await sent(page, 'changes_delete_copies'))[0].ids).toEqual(['c1']);
	await expect(page.getByRole('button', { name: 'Delete those put back…' })).toHaveCount(0);
});

test('someone who can only watch gets no ticks and no reverts', async ({ page }, testInfo) => {
	await look(page, 'dark');
	// A Reviewer in a project someone shared with them.
	const owner = '0190aaaa-0000-7000-8000-000000000001';
	const share = {
		projectKey: `${owner}/${MOCK_SEAT_PROJECT.id}`,
		projectName: MOCK_SEAT_PROJECT.id,
		ownerUsername: 'ned',
		role: 'reviewer',
		scope: 'project',
	};
	await page.addInitScript((s) => sessionStorage.setItem('ikenga_share', JSON.stringify(s)), {
		...share,
		projectId: MOCK_SEAT_PROJECT.id,
	});
	const me = {
		principal_id: '0190aaaa-0000-7000-8000-000000000002',
		username: 'ada',
		is_admin: false,
	};
	const mock = await installRemoteMock(page, {
		tier: 't1',
		me,
		responses: {
			...HOST,
			changes_view: changes([MIGRATION, ROUND, TEST]),
			changes_copies: [
				{
					id: 'c1',
					at: Date.now(),
					why: 'revert',
					who: [],
					files: [TEST.path],
					bytes: 9,
					restoredAt: null,
					until: Date.now() + 59 * 86_400_000,
				},
			],
			access_status: {
				tier: 't1',
				store: 'ok',
				principal: { principalId: me.principal_id, username: 'ada', isAdmin: false },
				credential: { via: 'session', deviceId: null, tier: 'full' },
				caps: ['files', 'sessions', 'approve'],
				adminStrength: false,
				publicUrl: null,
				sharingEnabled: true,
				share,
			},
		},
	});
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await page.getByRole('tab', { name: 'Changed' }).click({ timeout: 60_000 });
	await page.getByRole('button', { name: 'Open Changes' }).click();
	await expect(tab(page)).toContainText('View only');
	await expect(tab(page)).toContainText('Only an owner can let you commit or revert.');
	await expect(tab(page)).toContainText('3 files changed');
	await expect(tab(page).getByRole('checkbox')).toHaveCount(0);
	await expect(page.getByRole('button', { name: /Revert|More for/ })).toHaveCount(0);
	await page.getByRole('button', { name: 'Saved copies' }).click();
	await expect(tab(page)).toContainText('Only the owner can delete saved copies.');
	await expect(page.getByRole('button', { name: /Delete|Put back/ })).toHaveCount(0);
	const commit = page.getByRole('button', { name: 'Commit', exact: true });
	await expect(commit).toHaveAttribute('aria-disabled', 'true');
	await commit.click({ force: true });
	await shot(page, testInfo, 'changes-view-only.png');
	expect(mock.calls.filter((c) => /changes_(stage|revert|commit$)/.test(c.cmd))).toHaveLength(0);
});

test('someone who may change a shared project commits under their own name', async ({
	page,
}, testInfo) => {
	await look(page, 'dark');
	const share = {
		projectKey: `0190aaaa-0000-7000-8000-000000000001/${MOCK_SEAT_PROJECT.id}`,
		projectId: MOCK_SEAT_PROJECT.id,
		projectName: MOCK_SEAT_PROJECT.id,
		ownerUsername: 'ned',
		role: 'operator',
		scope: 'project',
		artifactPath: null,
	};
	await page.addInitScript((x) => sessionStorage.setItem('ikenga_share', JSON.stringify(x)), share);
	const me = { principal_id: '0190aaaa-0000-7000-8000-000000000002', username: 'ada' };
	const oid = 'c'.repeat(40);
	const mock = await installRemoteMock(page, {
		tier: 't1',
		me: { ...me, is_admin: false },
		responses: {
			...HOST,
			changes_view: { ...changes([{ ...TEST, tick: 'in' }, ROUND]), identity: false },
			changes_commit: {
				view: { ...changes([]), head: oid },
				committed: {
					id: 'x',
					state: 'committed',
					reason: null,
					output: '',
					seconds: 0,
					oid,
					files: 1,
					changedByHook: [],
					message: 'Mine',
				},
			},
			access_status: {
				tier: 't1',
				store: 'ok',
				principal: { principalId: me.principal_id, username: 'ada', isAdmin: false },
				credential: { via: 'session', deviceId: null, tier: 'full' },
				caps: ['files', 'sessions', 'dispatch', 'approve'],
				adminStrength: false,
				publicUrl: null,
				sharingEnabled: true,
				share,
			},
		},
	});
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await page.getByRole('tab', { name: 'Changed' }).click({ timeout: 60_000 });
	await page.getByRole('button', { name: 'Review and commit' }).click();
	const name = page.getByRole('textbox', { name: 'Your name on it' });
	await expect(name).toHaveValue('ada');
	await expect(tab(page)).toContainText('own checks don’t run for your commit');
	await expect(tab(page)).not.toContainText('Git doesn’t know your name');
	await page.getByRole('textbox', { name: 'Message' }).fill('Mine');
	await name.fill('Ada Obi');
	await expect(tab(page)).not.toContainText('stays in the project’s history');
	await page.getByRole('textbox', { name: /E-mail/ }).fill('ada@example.org');
	await expect(tab(page)).toContainText('stays in the project’s history');
	await shot(page, testInfo, 'changes-member.png');
	await page.getByRole('button', { name: /^Commit \d/ }).click();
	await expect(page.getByText(/^Committed 1 file as ccccccc/)).toBeVisible();
	const sent = mock.calls.filter((c) => c.cmd === 'changes_commit');
	expect(sent).toHaveLength(1);
	expect((sent[0]?.args as any).author).toEqual({ name: 'Ada Obi', email: 'ada@example.org' });
});

test('someone who was shared one file is told so, and nothing is asked', async ({ page }) => {
	await look(page, 'dark');
	await page.addInitScript((s) => sessionStorage.setItem('ikenga_share', JSON.stringify(s)), {
		projectKey: `0190aaaa-0000-7000-8000-000000000001/${MOCK_SEAT_PROJECT.id}`,
		projectId: MOCK_SEAT_PROJECT.id,
		projectName: MOCK_SEAT_PROJECT.id,
		ownerUsername: 'ned',
		role: 'guest',
		scope: 'artifact',
		artifactPath: 'STATUS.md',
	});
	const mock = await installRemoteMock(page, {
		tier: 't1',
		me: { principal_id: '0190aaaa-0000-7000-8000-000000000002', username: 'ada', is_admin: false },
		responses: HOST,
	});
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await expect(page.getByRole('main')).toBeVisible({ timeout: 60_000 });
	await expect(page.getByRole('tab', { name: 'Changed' })).toHaveCount(0);
	const address = page.getByRole('main').getByRole('textbox').first();
	await address.fill('/changes');
	await address.press('Enter');
	await expect(tab(page)).toContainText('This project’s changes aren’t shared with you');
	await expect(tab(page)).not.toContainText('No files changed');
	expect(mock.calls.filter((c) => c.cmd.startsWith('changes_'))).toHaveLength(0);
});

test('a narrow pane shows the list or the file, with a way back', async ({ page }, testInfo) => {
	await page.setViewportSize({ width: 760, height: 800 });
	await boot(page);
	await expect(page.getByText('Lines 9 to 12')).toBeHidden();
	await row(page, 'round.ts', '@lead').getByRole('button').click();
	await expect(page.getByText('Lines 9 to 12')).toBeVisible();
	await expect(row(page, 'STATUS.md')).toBeHidden();
	await shot(page, testInfo, 'changes-narrow.png');
	await page.getByRole('button', { name: 'Back to the list' }).click();
	await expect(row(page, 'round.ts', '@lead').getByRole('button')).toBeFocused();
});

for (const mode of ['dark', 'light'] as const) {
	test(`the sidebar’s Changed lists the same (${mode})`, async ({ page }, testInfo) => {
		await boot(page, {}, mode);
		await page.keyboard.press('Control+1');
		await page.getByRole('tab', { name: 'Changed' }).click();
		const side = page.locator('[data-changed-files]');
		await expect(side.getByRole('region', { name: 'Changed, @lead' })).toContainText('round.ts');
		await expect(side.getByRole('checkbox')).toHaveCount(0);
		await expect(side).toContainText('round.ts holds changes from more than one.');
		await shot(page, testInfo, `changes-sidebar-${mode}.png`);
		await side.locator(`[data-change-row="${STATUS.path}"]`).getByRole('button').click();
		await expect(page.getByRole('main').getByRole('tab', { name: /STATUS\.md/ })).toBeVisible();
		await side.getByRole('button', { name: 'Review and commit' }).click();
		await expect(tab(page)).toBeVisible();
	});
}

test('a file being written says so, and is looked at again soon', async ({ page }) => {
	const writing = { ...ROUND, lock: 'changing', parts: [], seen: 'changing-1' };
	await boot(page, {
		changes_view: changes([writing]),
		changes_file: { file: writing },
	});
	await expect(row(page, 'round.ts')).toContainText('being written');
	await row(page, 'round.ts').getByRole('button').click();
	await expect(row(page, 'round.ts').getByRole('checkbox')).toBeDisabled();
	await setMockResponse(page, 'changes_view', FULL);
	await setMockResponse(page, 'changes_file', ROUND_DETAIL);
	// Well before the usual five seconds.
	await expect(page.getByText('Lines 9 to 12')).toBeVisible({ timeout: 3000 });
});

test('a result that comes before the refreshed list is shown once', async ({ page }) => {
	// The list goes on saying the commit is under way.
	const stale = { ...FULL, committing: 'run-1' };
	await boot(page, {
		changes_view: stale,
		changes_commit_progress: {
			id: 'run-1',
			state: 'failed',
			reason: 'check',
			output: 'round.ts:19\n',
			seconds: 4,
			oid: null,
			files: 4,
			changedByHook: [],
			message: 'm',
		},
	});
	await expect(page.getByRole('alert').filter({ hasText: 'Nothing was committed' })).toBeVisible();
	await expect(page.getByRole('region', { name: 'What the checks printed' })).toHaveCount(1);
	await expect(page.getByText('Running the project’s checks…')).toHaveCount(0);
	// Nothing starts until the list is in.
	await page.getByLabel('Message').fill('Again');
	const commit = page.getByRole('button', { name: 'Commit 4 files' });
	await expect(commit).toHaveAttribute('aria-disabled', 'true');
	await commit.click({ force: true });
	expect(await sent(page, 'changes_commit')).toEqual([]);
	await setMockResponse(page, 'changes_view', FULL);
	await expect(commit).not.toHaveAttribute('aria-disabled', 'true', { timeout: 10_000 });
});
