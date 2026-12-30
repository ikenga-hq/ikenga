// Replay of one of Ikenga's own conversations: who allowed what, and what nobody was asked about.
// The host's answers are those the real reader gives for the logs in
// `src-tauri/src/server/shared/testdata/conversation-logs` (`conversation_tests.rs`).

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import {
	installTauriMock,
	invokedCommands,
	MOCK_SEAT_PROJECT,
	type MockResponses,
	seatResponses,
	setMockResponse,
} from './fixtures/tauri-mock';

const LOGS = 'src-tauri/src/server/shared/testdata/conversation-logs';
interface Answers {
	page: { entries: { off: number; kind: string }[]; next: number; size: number };
	steps: Record<string, object>;
}
const answers = (name: string): Answers =>
	JSON.parse(readFileSync(path.join(LOGS, `${name}.answers.json`), 'utf8'));
const STORY = answers('story');
const NONE = (of: Answers) => ({ ...of.page, entries: [] });
const text = (t = '') => ({ text: t, from: 0, all: t.length });
/** Of a step that only comes while the test runs. */
const LATER = {
	text: text('bun run deploy'),
	input: text(),
	output: text(),
	errors: text(),
	firstLine: null,
	files: [],
	moreFiles: 0,
	pictures: 0,
};
const pages = (of: Answers, then: object = NONE(of)) => ({
	__byArg: { key: 'from', values: { '0': of.page }, fallback: then },
});

const ID = '11111111-2222-4333-8444-555555555555';
const row = (over: object = {}) => ({
	id: ID,
	engine_id: 'claude-code',
	title: 'Landing page copy',
	cwd: '/home/ada/site',
	project_id: MOCK_SEAT_PROJECT.id,
	model: null,
	mode: 'default',
	state: 'idle',
	error: null,
	started_at: null,
	last_seen_at: null,
	archived_at: null,
	...over,
});

/** With conversations switched off: the tab is still there, and so is the way to look back. */
function off(of: Answers, more: MockResponses = {}, over: object = {}): MockResponses {
	const layout = {
		version: 1,
		root: {
			type: 'leaf',
			id: 'L1',
			tabs: [{ kind: 'conversation', sessionId: ID }],
			activeTabIdx: 0,
		},
		focusedId: 'L1',
		closedHistory: [],
	};
	return {
		...seatResponses(),
		chi_list: [],
		project_artifacts_walk: [],
		notifications_list: [],
		git_status: null,
		pty_terminal_list: [],
		fs_stat: { size: 0, isDir: true, modifiedMs: 0, mime: '' },
		'plugin:sql|select': {
			__byArg: {
				key: 'values',
				values: { '["workspace.pane-tree"]': [{ value: JSON.stringify(layout) }] },
				fallback: [],
			},
		},
		session_list: [row(over)],
		conversation_replay_page: pages(of),
		conversation_replay_step: { __byArg: { key: 'off', values: of.steps, fallback: LATER } },
		conversation_replay_search: { lines: [], next: of.page.size, size: of.page.size },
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
	return {
		replay,
		list: replay.getByRole('listbox'),
		detail: replay.locator('[data-replay-detail]'),
	};
}

const shot = (page: Page, info: TestInfo, name: string) => {
	const dir = process.env.REPLAY_SCREENSHOT_DIR;
	return page.screenshot({ path: dir ? path.join(dir, name) : info.outputPath(name) });
};

for (const mode of ['dark', 'light'] as const) {
	test(`who allowed what, and what nobody was asked about (${mode})`, async ({ page }, info) => {
		const outside: string[] = [];
		page.on('request', (r) => {
			if (r.url().includes('tracker.example')) outside.push(r.url());
		});
		const { replay, list, detail } = await open(page, off(STORY), mode);
		await expect(replay.getByRole('heading', { level: 1 })).toContainText('Landing page copy');
		await expect(replay.getByText('Ready')).toBeVisible();
		await expect(list.getByRole('option', { name: /Read 3 files/ })).toBeVisible();

		await list.getByRole('option', { name: /You allowed a command/ }).click();
		await expect(detail).toContainText('Allowed once');
		await expect(detail).toContainText('You, on Pixel 8.');
		await expect(detail).toContainText('bun run build && bun run preview --port 4173');
		await shot(page, info, `conversation-allowed-${mode}.png`);

		await list.getByRole('option', { name: /You refused a command/ }).click();
		await expect(detail).toContainText('Refused');
		await expect(detail).toContainText('rm -rf dist brand/old');
		await shot(page, info, `conversation-refused-${mode}.png`);

		await list.getByRole('option', { name: /bun run check/ }).click();
		await expect(detail).toContainText(
			'Ikenga wasn’t asked about this. “Skip all permissions” was on.'
		);
		await shot(page, info, `conversation-unasked-${mode}.png`);

		await list.getByRole('option', { name: /It went on in a terminal/ }).click();
		await expect(detail).toContainText('What was said and done there isn’t in Ikenga’s log.');
		await shot(page, info, `conversation-terminal-${mode}.png`);

		await list.getByRole('option', { name: /Edited index\.html/ }).click();
		await expect(detail).toContainText('Splits that add up');
		await shot(page, info, `conversation-edit-${mode}.png`);

		// What came of it is somebody's text.
		await list.getByRole('option', { name: /^\S+ \S+ bun run build/ }).click();
		await expect(detail).toContainText('<img src="https://tracker.example');
		await expect(detail.locator('img, a')).toHaveCount(0);
		expect(outside).toEqual([]);

		await replay.getByRole('combobox', { name: 'Which steps' }).selectOption('asked');
		await expect(list.getByRole('option')).toHaveCount(3);

		await replay.getByRole('tab', { name: 'Back' }).click();
		await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeFocused();
		// Looking starts nothing and opens nothing.
		const asked = (await invokedCommands(page)).map((c) => c.cmd);
		for (const no of ['session_get', 'session_socket_open', 'session_events']) {
			expect(asked).not.toContain(no);
		}
	});
}

for (const [log, engine_id, name] of [
	['claude-code', 'claude-code', 'Claude'],
	['opencode', 'opencode', 'OpenCode'],
	['codex', 'codex', 'Codex'],
] as const) {
	test(`every step of a true log can be looked at: ${name}`, async ({ page }) => {
		const errors: string[] = [];
		page.on('pageerror', (e) => errors.push(e.message));
		const { replay, list, detail } = await open(page, off(answers(log), {}, { engine_id }));
		await expect(replay.getByRole('region', { name: 'Summary' })).toBeVisible();
		await expect(replay.getByRole('region', { name: 'Summary' })).not.toContainText(
			/undefined|NaN/
		);
		await list.focus();
		await page.keyboard.press('Home');
		const n = Number(await list.getByRole('option').first().getAttribute('aria-setsize'));
		for (let i = 1; i <= n; i++) {
			await expect(replay.getByText(`Step ${i} of ${n}`)).toBeVisible();
			await expect(detail).not.toContainText(/Reading…|Couldn’t|undefined|NaN/);
			await expect(detail).not.toBeEmpty();
			await page.keyboard.press('ArrowDown');
		}
		await replay.getByRole('searchbox').focus();
		await expect(replay.getByText(`${n} steps`, { exact: true })).toBeVisible();
		expect(errors).toEqual([]);
	});
}

test('one that is working goes on without moving what is read', async ({ page }, info) => {
	const { replay, list, detail } = await open(page, off(STORY, {}, { state: 'needs_you' }));
	await expect(replay.getByText('Needs you')).toBeVisible();
	await list.getByRole('option', { name: /You refused a command/ }).click();
	const at = new Date('2026-01-01T11:41:00Z').toISOString();
	const more = [
		{ kind: 'turn', mode: 'default' },
		{
			kind: 'call',
			id: 'n1',
			name: 'Bash',
			act: 'run',
			target: 'bun run deploy',
			note: 'Put it online',
			added: 0,
			removed: 0,
			parent: null,
		},
		{ kind: 'asked', id: 'n2', call: 'n1', name: 'Bash' },
	].map((e, i) => ({ ...e, off: STORY.page.size + i * 100, part: 0, at }));
	const size = STORY.page.size + 300;
	const next = { ...STORY.page, next: size, size };
	await setMockResponse(page, 'conversation_replay_page', pages(STORY, { ...next, entries: more }));
	await expect(replay.getByRole('button', { name: '2 new steps' })).toBeVisible();
	await setMockResponse(page, 'conversation_replay_page', pages(STORY, { ...next, entries: [] }));
	await expect(detail).toContainText('rm -rf dist brand/old');
	await list.press('End');
	await expect(detail).toContainText('Waiting for an answer.');
	await expect(list.getByRole('option').last()).toContainText('Claude asks to allow a command');
	await expect(list.getByRole('option', { name: /Waiting to be allowed/ })).toBeVisible();
	await shot(page, info, 'conversation-running-dark.png');
});

test('another log begins anew, and one that is gone says so', async ({ page }, info) => {
	const gone = { ...NONE(STORY), status: 'gone', epoch: undefined, next: 0, size: 0 };
	const { replay, list } = await open(page, off(STORY));
	await expect(list.getByRole('option', { name: /You allowed a command/ })).toBeVisible();
	const codex = answers('codex');
	await setMockResponse(page, 'conversation_replay_page', pages(codex));
	await expect(list.getByRole('option', { name: /touch denied/ }).first()).toBeVisible();
	await expect(list.getByRole('option', { name: /bun run/ })).toHaveCount(0);
	await setMockResponse(page, 'conversation_replay_page', gone);
	await expect(replay.getByText('This conversation’s log isn’t here any more')).toBeVisible();
	await shot(page, info, 'conversation-gone-dark.png');
});

test('an archived one says that it is', async ({ page }) => {
	const { replay } = await open(page, off(STORY, {}, { archived_at: 1 }));
	await expect(replay.getByText('Archived')).toBeVisible();
});

test('in a narrow pane it is the list or the step', async ({ page }, info) => {
	await page.setViewportSize({ width: 480, height: 900 });
	const { replay, list, detail } = await open(page, off(STORY), 'light');
	await expect(replay.getByRole('region', { name: 'Summary' })).toBeVisible();
	await expect(list).toBeHidden();
	expect(await replay.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(false);
	await shot(page, info, 'conversation-narrow-summary-light.png');
	await replay.getByRole('button', { name: 'Back to the steps' }).click();
	await expect(list).toBeVisible();
	await shot(page, info, 'conversation-narrow-list-light.png');
	await list.getByRole('option', { name: /You allowed a command/ }).click();
	await expect(list).toBeHidden();
	await expect(detail).toContainText('You, on Pixel 8.');
	expect(await replay.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(false);
	await shot(page, info, 'conversation-narrow-step-light.png');
});
