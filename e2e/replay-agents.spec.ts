// Replay: what another agent did that the session had at work, and the way back.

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

const SESSION = '11111111-2222-4333-8444-555555555555';
const ROOT = MOCK_SEAT_PROJECT.root_path;
const at = '2026-01-01T11:00:00.000Z';
const HELPER = 'a50e9b6a9ff63af28';
let off = 0;
const next = () => {
	off += 100;
	return off;
};
const tool = (id: string, name: string, act: string, target: string, agent?: string) => [
	{ kind: 'tool', id, name, act, target, note: '', off: next(), part: 0, at },
	{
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
		at,
		...(agent && { agent }),
	},
];
const you = (text: string) => ({ kind: 'you', text, pictures: 0, off: next(), part: 0, at });
const steps = (entries: object[], status = 'ok') => ({
	status,
	entries,
	next: 100_000,
	size: 100_000,
	restarted: false,
	beginsLater: false,
	keptDays: 30,
});
const MAIN = steps([
	you('Tidy up the site'),
	...tool('b1', 'Bash', 'run', 'bun run build'),
	...tool('t1', 'Agent', 'agent', 'Look for old links', HELPER),
	...tool('b2', 'Bash', 'run', 'bun run check'),
	...tool('t9', 'Agent', 'agent', 'Lost one'),
]);
const OUTER = steps([
	you('Find every link that leads nowhere'),
	...tool('g1', 'Grep', 'search', 'href='),
	...tool('t2', 'Agent', 'agent', 'Check the footer'),
]);
const INNER = steps([
	you('Check the footer'),
	...tool('r1', 'Read', 'read', `${ROOT}/footer.html`),
]);
const none = { text: '', from: 0, all: 0 };
const DETAIL = {
	text: { text: 'Find every link', from: 0, all: 15 },
	input: none,
	output: none,
	errors: none,
	firstLine: null,
	files: [],
	moreFiles: 0,
	pictures: 0,
};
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
const byAgent = (key: string, values: object) => ({
	__byArg: { key, values, fallback: steps([], 'noAgent') },
});

const saved = (): MockResponses => ({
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
				'["terminal.tabs"]': [
					{
						value: JSON.stringify([
							{
								id: 'e2e-term-1',
								title: 'Tidy up',
								spec: { cwd: ROOT, cmd: ['claude'], wrap: { engine: 'claude' } },
								ptyId: null,
								lastClaudeSessionId: SESSION,
								mode: 'ephemeral',
								status: 'exited',
								wasRunning: false,
								exitCode: 0,
								createdAt: Date.now(),
								owner: { kind: 'sidepane' },
							},
						]),
					},
				],
				'["workspace.pane-tree"]': [{ value: JSON.stringify(LAYOUT) }],
			},
			fallback: [],
		},
	},
	session_replay_page: byAgent('agent', {
		null: MAIN,
		[JSON.stringify({ call: 't1', id: HELPER })]: OUTER,
		[JSON.stringify({ call: 't2', id: null })]: INNER,
	}),
	session_replay_step: DETAIL,
	session_replay_cost: 1.12,
	session_replay_search: { lines: [], next: 100_000, size: 100_000 },
});

async function open(page: Page, mode: 'dark' | 'light') {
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
	await installTauriMock(page, { responses: saved() });
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await page.getByRole('button', { name: 'Replay', exact: true }).click();
	const replay = page.getByRole('region', { name: 'Replay' });
	await expect(replay.getByRole('region', { name: 'Summary' })).toBeVisible();
	return replay;
}

const shot = (page: Page, info: TestInfo, name: string) => {
	const dir = process.env.REPLAY_SCREENSHOT_DIR;
	return page.screenshot({ path: dir ? path.join(dir, name) : info.outputPath(name) });
};

for (const mode of ['dark', 'light'] as const) {
	test(`an agent’s own steps, one inside it, and back to the same place (${mode})`, async ({
		page,
	}, info) => {
		const replay = await open(page, mode);
		const list = replay.getByRole('listbox');
		const into = replay.getByRole('button', { name: 'What it did, step by step' });
		const back = replay.getByRole('button', { name: 'Back to where this agent was started' });
		await list.getByRole('option', { name: /Look for old links/ }).click();
		await into.click();

		await expect(replay.getByText('Another agent: Look for old links')).toBeVisible();
		await expect(list.getByRole('option')).toHaveCount(3);
		// Claude told it that, not the person.
		await expect(list.getByRole('option').first()).toContainText('What it was told');
		// What it cost by itself nobody says, so nothing does.
		await expect(replay.getByRole('region', { name: 'Summary' })).not.toContainText('Cost');
		await expect(list).toBeFocused();
		await shot(page, info, `replay-agent-${mode}.png`);

		await list.getByRole('option', { name: /Check the footer/ }).click();
		await into.click();
		await expect(replay.getByText('Another agent: Check the footer')).toBeVisible();
		await expect(list.getByRole('option', { name: /footer\.html/ })).toBeVisible();

		await back.click();
		await expect(replay.getByText('Another agent: Look for old links')).toBeVisible();
		await expect(replay.getByText('Step 3 of 3')).toBeVisible();
		await back.click();
		await expect(replay.getByText('Step 3 of 5')).toBeVisible();
		await expect(list).toBeFocused();
		await expect(into).toBeVisible();

		const asked = (await invokedCommands(page)).filter((c) => c.cmd === 'session_replay_step');
		expect(asked.some((c) => JSON.stringify(c.args.agent)?.includes('t1'))).toBe(true);
	});
}

test('one that isn’t kept says so, and leads back', async ({ page }) => {
	const replay = await open(page, 'dark');
	await replay
		.getByRole('listbox')
		.getByRole('option', { name: /Lost one/ })
		.click();
	await replay.getByRole('button', { name: 'What it did, step by step' }).click();
	await expect(replay.getByText('What this agent did isn’t here')).toBeVisible();
	await replay.getByRole('button', { name: 'Back to where this agent was started' }).click();
	await expect(replay.getByText('Step 5 of 5')).toBeVisible();
});

test('in a narrow pane too', async ({ page }, info) => {
	await page.setViewportSize({ width: 480, height: 900 });
	const replay = await open(page, 'light');
	await replay.getByRole('button', { name: 'Back to the steps' }).click();
	const list = replay.getByRole('listbox');
	await list.getByRole('option', { name: /Look for old links/ }).click();
	await replay.getByRole('button', { name: 'What it did, step by step' }).click();
	await expect(replay.getByText('Another agent: Look for old links')).toBeVisible();
	expect(await replay.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(false);
	await shot(page, info, 'replay-agent-narrow-light.png');
	await replay.getByRole('button', { name: 'Back to where this agent was started' }).click();
	await expect(replay.getByRole('button', { name: 'What it did, step by step' })).toBeVisible();
});
