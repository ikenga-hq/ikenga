// Chi, end to end against the mocked host: the sidebar's session list, the
// Companion as one session's panel, and the rule that looking at a session
// never changes where instructions go.

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import {
	artifactScan,
	emitHostEvent,
	installTauriMock,
	invokedCommands,
	MOCK_SEAT_PROJECT,
	type MockResponses,
	seatResponses,
	seatTerminalResponses,
	setMockResponse,
} from './fixtures/tauri-mock';

const NOW = Date.now();
const MIN = 60_000;
const ROOT = MOCK_SEAT_PROJECT.root_path;
/** `lead` runs in this terminal, `review` in the other. */
const LEAD = 'e2e-term-3';
const REVIEW = 'e2e-term-1';

function ask(id: number, terminalId: string, text: string, minutes: number, held = false) {
	return {
		id,
		kind: 'permission',
		title: 'wants to run a command',
		body: text,
		source: 'iyke.hooks',
		dedupeKey: null,
		count: 1,
		createdAt: NOW - minutes * MIN,
		updatedAt: NOW - minutes * MIN,
		readAt: null,
		resolvedAt: null,
		projectId: MOCK_SEAT_PROJECT.id,
		action: {
			kind: held ? 'permission.decide' : 'open.terminal',
			terminalId,
			...(held ? { requestId: `r-${id}` } : {}),
			ask: { tool: 'Bash', text, clipped: false, says: null, cwd: ROOT },
		},
	};
}
const needs = (rows: unknown[]) => ({
	__byArg: { key: 'needsYou', values: { true: rows }, fallback: [] },
});
const FAILED = {
	...ask(9, '', '', 200),
	kind: 'run_failed',
	title: 'Catalogue sync failed at step 3',
	body: '429 from registry',
	action: { kind: 'open.chi_run', runId: 'e2e-run-nightly', status: 'failed' },
};

const HOST: MockResponses = {
	...seatResponses(),
	...seatTerminalResponses(),
	chi_list: [],
	project_artifacts_scan: artifactScan([]),
	notifications_list: needs([ask(1, REVIEW, 'git push origin fix/split-rounding', 4)]),
	term_hooks_statusline_snapshot: {},
};

function shotPath(testInfo: TestInfo, name: string): string {
	const dir = process.env.CHI_SCREENSHOT_DIR;
	return dir ? path.join(dir, name) : testInfo.outputPath(name);
}

async function boot(page: Page, responses: MockResponses = HOST, mode: 'dark' | 'light' = 'dark') {
	await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi']));
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
	}, mode);
	await installTauriMock(page, { responses });
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await expect(page.getByTestId('needs-you-button')).toBeVisible({ timeout: 60_000 });
}

/** The hook events one turn sends. */
async function works(page: Page, terminal: string, prompt: string) {
	const send = (hook_event_name: string, more: Record<string, unknown> = {}) =>
		emitHostEvent(page, 'hooks://event', {
			ikenga_terminal_id: terminal,
			hook_event_name,
			...more,
		});
	const tool = async (id: string, tool_name: string, tool_input: Record<string, unknown>) => {
		await send('PreToolUse', { tool_use_id: id, tool_name, tool_input });
		await send('PostToolUse', { tool_use_id: id, tool_name, tool_input });
	};
	await send('UserPromptSubmit', { prompt });
	await tool('1', 'Read', { file_path: `${ROOT}/src/splits/round.ts` });
	await tool('2', 'Edit', {
		file_path: `${ROOT}/src/splits/round.ts`,
		old_string: 'a\nb\nc',
		new_string: 'a\nx\ny\nc',
	});
	await tool('3', 'Bash', { command: 'bun test splits' });
}

async function figures(page: Page, terminal: string) {
	await emitHostEvent(page, 'statusline://snapshot', {
		ikenga_terminal_id: terminal,
		cost: { total_cost_usd: 0.84, total_duration_ms: 18 * MIN },
		context_window: { used_percentage: 41.2 },
	});
}

const list = (page: Page) => page.getByRole('listbox', { name: 'Seats and unseated sessions' });
const row = (page: Page, name: string) =>
	list(page).getByRole('option', { name: new RegExp(`^@${name},`) });
const panel = (page: Page) => page.getByRole('complementary', { name: 'Chi companion' });
const box = (page: Page) => page.getByRole('textbox', { name: 'Dispatch an instruction' });

for (const mode of ['dark', 'light'] as const) {
	test(`screenshots (${mode})`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await boot(
			page,
			{
				...HOST,
				notifications_list: needs([
					ask(1, REVIEW, 'git push origin fix/split-rounding', 4),
					FAILED,
				]),
			},
			mode
		);
		await page.keyboard.press('Control+2');
		await works(page, LEAD, 'Check the rounding fix and push it if tests pass');
		await figures(page, LEAD);
		await row(page, 'lead').click();
		await expect(panel(page)).toContainText('$0.84');
		await page.screenshot({ path: shotPath(testInfo, `chi-working-${mode}.png`) });
		await row(page, 'review').click();
		await expect(panel(page)).toContainText('git push origin');
		await page.screenshot({ path: shotPath(testInfo, `chi-asking-${mode}.png`) });
	});
}

test('Always saves just the request it was pressed on, for the project that asked', async ({
	page,
}, testInfo) => {
	const FILE = '/home/e2e/label-ops/.claude/settings.local.json';
	const asks = (request_id: string, command: string) =>
		emitHostEvent(page, 'hooks://event', {
			ikenga_terminal_id: LEAD,
			hook_event_name: 'PermissionRequest',
			request_id,
			held: true,
			tool_name: 'Bash',
			tool_input: { command },
			cwd: '/home/e2e/label-ops',
		});
	await boot(page, {
		...HOST,
		// Another project than the one that is open.
		claude_permission_always_offer: {
			why: null,
			offer: {
				rule: 'Bash(bun run lint)',
				covers: null,
				projectId: 'label-ops',
				project: 'Label Ops',
				path: FILE,
				git: 'not_ignored',
			},
		},
		claude_permission_rule_edit: { files: [] },
	});
	await page.route('**/iyke/hooks/decision', (r) => r.fulfill({ json: { gated: true } }));
	await page.keyboard.press('Control+2');
	await row(page, 'lead').click();
	await asks('a-1', 'bun run lint');
	const card = panel(page).locator('[data-permission-card="a-1"]');
	await expect(card).toContainText('Always saves Bash(bun run lint) for you in Label Ops.');
	await expect(card).toContainText(FILE);
	await expect(card).toContainText('Git doesn’t ignore this file');
	await page.screenshot({ path: shotPath(testInfo, 'chi-always.png') });
	await card.getByRole('button', { name: 'Always for this project' }).click();
	await expect(card).toContainText(`Saved Bash(bun run lint) in ${FILE}`);
	const edits = (await invokedCommands(page)).filter(
		(c) => c.cmd === 'claude_permission_rule_edit'
	);
	expect(edits.map((c) => c.args)).toEqual([
		{
			projectId: 'label-ops',
			file: 'local',
			list: 'allow',
			op: 'add',
			rule: 'Bash(bun run lint)',
		},
	]);

	// One a rule would widen: Allow once and Deny, and the reason.
	await setMockResponse(page, 'claude_permission_always_offer', {
		offer: null,
		why: 'Its text has a character that a rule would read as a pattern.',
	});
	await asks('a-2', 'rm -rf dist/*');
	const other = panel(page).locator('[data-permission-card="a-2"]');
	await expect(other).toContainText('Always isn’t offered. Its text has a character');
	await expect(other.getByRole('button')).toHaveText(['Allow once', 'Deny']);
});

test('the list, the board, the strip and Home say the same about a session', async ({ page }) => {
	await boot(page);
	// At rest: the strip carries the request on its seat.
	await expect(page.locator('[data-mono="review"] [data-attention="permission"]')).toHaveText('1');
	await expect(page.locator('[data-home-needs="1"]')).toContainText('@review');
	await page.keyboard.press('Control+2');
	await expect(row(page, 'review')).toHaveAttribute('data-group', 'needs');
	await works(page, LEAD, 'Check the rounding fix');
	await expect(row(page, 'lead')).toHaveAttribute('data-group', 'working');
	await expect(row(page, 'lead')).toContainText('Check the rounding fix');

	await page.getByRole('button', { name: 'All seats', exact: true }).click();
	const cell = (seat: string) =>
		page.locator(`.chi-board [data-row-key="seat:seat-${seat}"] .state`);
	await expect(cell('review')).toHaveText('needs you');
	await expect(cell('lead')).toHaveText('working');
	await expect(cell('docs')).toHaveText('ended');

	// Answered in its terminal: gone everywhere, with nothing refreshed by hand.
	await setMockResponse(page, 'notifications_list', needs([]));
	await emitHostEvent(page, 'notifications://changed', {
		reason: 'resolved',
		notification: null,
		muted: false,
	});
	await expect(row(page, 'review')).toHaveAttribute('data-group', 'quiet');
	await expect(cell('review')).toHaveText('ready');
	await expect(page.getByTestId('needs-you-button')).toHaveText('Nothing waiting');
	await emitHostEvent(page, 'hooks://event', { ikenga_terminal_id: LEAD, hook_event_name: 'Stop' });
	await expect(row(page, 'lead')).toContainText('ready');
	await expect(cell('lead')).toHaveText('ready');
});

test('looking at a session opens it and never changes where instructions go', async ({ page }) => {
	await boot(page);
	await page.keyboard.press('Control+2');
	await row(page, 'lead').click();
	await expect(panel(page).getByRole('heading', { name: '@lead' })).toBeVisible();
	await expect(page.getByRole('main').getByRole('tab', { selected: true })).toContainText('claude');
	await expect(page.getByRole('button', { name: /^Dispatch target: New session/ })).toBeVisible();
	await panel(page).getByRole('button', { name: 'Send to @lead instead' }).click();
	await row(page, 'docs').click();
	await expect(panel(page).getByRole('heading', { name: '@docs' })).toBeVisible();
	await expect(page.getByRole('button', { name: /^Dispatch target: @lead/ })).toBeVisible();
});

test('a session asking in its terminal gets no text until it is answered', async ({ page }) => {
	await boot(page);
	await page.keyboard.press('Control+2');
	await row(page, 'review').click();
	await panel(page).getByRole('button', { name: 'Send to @review instead' }).click();
	await expect(box(page)).toHaveAttribute('placeholder', 'Answer its request first');
	await box(page).fill('carry on');
	await box(page).press('Enter');
	await expect(panel(page).getByRole('alert')).toHaveText(
		'Not sent: Answer its request first'
	);
	await expect(box(page)).toHaveValue('carry on');
	expect((await invokedCommands(page)).map((c) => c.cmd)).not.toContain('seats_resolve');
	await expect(panel(page).getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
});

test('the panel: what was reported, a dash with the reason for what was not', async ({ page }) => {
	await boot(page);
	await page.keyboard.press('Control+2');
	await works(page, LEAD, 'Check the rounding fix');
	await figures(page, LEAD);
	await row(page, 'lead').click();
	const part = (name: string) => panel(page).getByRole('region', { name, exact: true });
	await expect(part('This session')).toContainText('18 min');
	await expect(part('This session')).toContainText('41%');
	await expect(part('Changed files')).toContainText('+2 −1');
	await expect(part('Changed files')).toContainText('src/splits/round.ts');
	await expect(part('Recent tools').getByRole('listitem').first()).toContainText('bun test splits');
	await row(page, 'review').click();
	await expect(part('This session')).toContainText(
		'Codex doesn’t report time, cost or context used.'
	);
	await expect(part('This session')).not.toContainText('$0');
});

test('keyboard: every row and action without a mouse, focus always visible', async ({ page }) => {
	await boot(page);
	await page.keyboard.press('Control+2');
	await row(page, 'review').focus();
	await page.keyboard.press('End');
	await expect(row(page, 'docs')).toBeFocused();
	await expect(panel(page).getByRole('heading', { name: '@docs' })).toBeVisible();
	await page.keyboard.press('Shift+F10');
	await expect(page.getByRole('menu', { name: 'Seat actions for @docs' })).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(row(page, 'docs')).toBeFocused();
	await page.keyboard.press('F2');
	await expect(page.getByRole('textbox', { name: 'New name for @docs' })).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(row(page, 'docs')).toBeVisible();
});
