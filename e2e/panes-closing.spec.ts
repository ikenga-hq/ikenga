// Panes against a mocked host: maximising, closing what still runs, and a
// narrow window. What a hidden terminal is asked to do is read from the calls
// the host gets: no resize, no kill, no second attach.

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import {
	emitHostEvent,
	installTauriMock,
	invokedCommands,
	type MockResponses,
	seatResponses,
	seatTerminalResponses,
	setMockResponse,
} from './fixtures/tauri-mock';

const b64 = (s: string) => Buffer.from(s).toString('base64');
const HOST: MockResponses = {
	...seatResponses(),
	...seatTerminalResponses(),
	chi_list: [],
	project_artifacts_walk: [],
	notifications_list: [],
	git_status: null,
	pty_attach_begin: {
		data: b64('› carry on\r\n\r\n  Reading 4 files\r\n'),
		end_offset: 40,
		token: 1,
	},
	pty_attach_arm: true,
	fs_read: { bytes: [...Buffer.from('one\n')], mime: 'text/plain' },
};

async function boot(page: Page, more: MockResponses = {}, mode: 'dark' | 'light' = 'dark') {
	await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi']));
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
	}, mode);
	await installTauriMock(page, { responses: { ...HOST, ...more } });
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await expect(page.getByRole('main')).toBeVisible({ timeout: 60_000 });
	await expect(unseen(page)).toHaveText('2 running, not open');
}

const panes = (page: Page) => page.locator('[data-pane-id]');
const inView = (page: Page) => page.locator('[data-pane-id]:not([data-pane-hidden])');
const unseen = (page: Page) => page.locator('[data-seg="unseen"]');
const terminals = (page: Page) => page.locator('[data-pane-id] .xterm');
const calls = async (page: Page, cmd: string) =>
	(await invokedCommands(page)).filter((c) => c.cmd === cmd).map((c) => c.args as any);

const focused = (page: Page) => page.locator('[data-pane-id][data-focused="true"]');
/** From the pane's ⋯ menu: in a terminal Ctrl+\\ and Ctrl+W are the shell's. */
async function more(page: Page, item: string) {
	await focused(page).getByRole('button', { name: 'More pane actions' }).click();
	await page.getByRole('menuitem', { name: item }).click();
}

/** Open both running terminals, each in a pane of its own. */
async function twoTerminals(page: Page) {
	for (const n of [1, 2]) {
		await more(page, 'Split right');
		await expect(panes(page)).toHaveCount(n + 1);
		await unseen(page).click();
		await page
			.getByRole('dialog', { name: 'Running, not open here' })
			.getByRole('button', { name: /^Open / })
			.first()
			.click();
		await expect(terminals(page)).toHaveCount(n);
	}
	await expect(unseen(page)).toHaveCount(0);
	// The first fit of each has landed.
	await expect.poll(async () => (await calls(page, 'pty_resize')).length).toBeGreaterThan(1);
	await page.waitForTimeout(400);
}

async function shot(page: Page, testInfo: TestInfo, name: string) {
	const dir = process.env.CHANGES_SCREENSHOT_DIR;
	await page.screenshot({ path: dir ? path.join(dir, name) : testInfo.outputPath(name) });
}

for (const mode of ['dark', 'light'] as const) {
	test(`drawn (${mode})`, async ({ page }, testInfo) => {
		await boot(page, {}, mode);
		await twoTerminals(page);
		await shot(page, testInfo, `panes-all-${mode}.png`);
		await page.keyboard.press('Control+Shift+Enter');
		await expect(inView(page)).toHaveCount(1);
		await page.waitForTimeout(300);
		await shot(page, testInfo, `panes-maximised-${mode}.png`);
		await page.getByRole('button', { name: 'Show all 3 panes' }).click();
		await more(page, 'Close pane');
		await expect(page.getByRole('dialog')).toBeVisible();
		await shot(page, testInfo, `panes-closing-${mode}.png`);
	});
}

test('maximising leaves the hidden terminals exactly as they were', async ({ page }) => {
	await boot(page);
	await twoTerminals(page);
	const focused = await page.locator('[data-focused="true"] .xterm').count();
	expect(focused).toBe(1);
	const box = (i: number) => panes(page).nth(i).boundingBox();
	const before = await Promise.all([0, 1, 2].map(box));
	await terminals(page).evaluateAll((els) => {
		for (const el of els) (el as any).__same = true;
	});
	const resized = (await calls(page, 'pty_resize')).length;
	const attached = (await calls(page, 'pty_attach_begin')).length;

	await page.keyboard.press('Control+Shift+Enter');
	await expect(inView(page)).toHaveCount(1);
	const tree = (await page.locator('[data-pane-tree]').boundingBox())!;
	const one = (await inView(page).boundingBox())!;
	expect(one).toEqual(tree);
	// The others are out of sight and can't be reached, in the same place.
	expect(await box(0)).toEqual(before[0]);
	expect(await box(1)).toEqual(before[1]);
	await expect(panes(page).nth(0)).toBeHidden();
	await expect.poll(async () => (await calls(page, 'pty_resize')).length).toBeGreaterThan(resized);

	// The divider under it can't be dragged from here.
	const at = before[1]!.x - 2;
	await page.mouse.move(at, 400);
	await page.mouse.down();
	await page.mouse.move(at + 120, 400, { steps: 5 });
	await page.mouse.up();
	expect(await box(1)).toEqual(before[1]);

	// Only the terminal on screen changed size.
	const after = (await calls(page, 'pty_resize')).slice(resized);
	expect(new Set(after.map((c) => c.id)).size).toBe(1);

	await page.keyboard.press('Control+Shift+Enter');
	await expect(inView(page)).toHaveCount(3);
	expect(await Promise.all([0, 1, 2].map(box))).toEqual(before);
	await page.waitForTimeout(300);
	const all = (await calls(page, 'pty_resize')).slice(resized);
	expect(new Set(all.map((c) => c.id)).size).toBe(1);
	// Nothing was mounted anew, attached again or ended.
	expect(await terminals(page).evaluateAll((els) => els.every((el) => (el as any).__same))).toBe(
		true
	);
	expect((await calls(page, 'pty_attach_begin')).length).toBe(attached);
	expect(await calls(page, 'pty_kill')).toEqual([]);
});

for (const reducedMotion of ['reduce', 'no-preference'] as const) {
	test(`the keyboard goes along to the pane that is shown (${reducedMotion})`, async ({ page }) => {
		await boot(page);
		await page.emulateMedia({ reducedMotion });
		await twoTerminals(page);
		await page.keyboard.press('Control+Shift+Enter');
		await expect(inView(page)).toHaveCount(1);
		// Typed at once, as someone who knows the keys does.
		await page.evaluate(() => {
			const key = (init: KeyboardEventInit) =>
				document.activeElement?.dispatchEvent(
					new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
				);
			key({ key: '2', code: 'Digit2', altKey: true });
		});
		await page.keyboard.type('y');
		await expect.poll(async () => (await calls(page, 'pty_write')).length).toBe(1);
		// @lead's terminal, the one in the second pane.
		expect((await calls(page, 'pty_write'))[0]).toMatchObject({ id: 'e2e-pty-3', data: 'y' });
		await expect(inView(page)).toHaveCount(1);
		// Tab never lands in a pane that can't be seen.
		for (let i = 0; i < 12; i++) {
			await page.keyboard.press('Shift+Tab');
			const lost = await page.evaluate(
				() => !!document.activeElement?.closest('[data-pane-hidden]')
			);
			expect(lost).toBe(false);
		}
	});
}

test('a request in a hidden pane is still seen', async ({ page }) => {
	await boot(page);
	await twoTerminals(page);
	await page.keyboard.press('Control+Shift+Enter');
	await setMockResponse(page, 'notifications_list', [
		{
			id: 1,
			kind: 'permission',
			severity: 'warning',
			title: 'wants to run a command',
			body: 'bun run db:migrate',
			action: { kind: 'open.terminal', terminalId: 'e2e-term-3' },
			read_at: null,
			resolved_at: null,
			created_at: Date.now() - 60_000,
		},
	]);
	await emitHostEvent(page, 'notifications://changed', {});
	await expect(page.getByTestId('needs-you-button')).toContainText('1 needs you', {
		timeout: 20_000,
	});
	await expect(inView(page)).toHaveCount(1);
});

test('a running agent is asked about, kept by default, and found again', async ({ page }) => {
	await boot(page);
	await twoTerminals(page);
	await more(page, 'Close pane');
	const ask = page.getByRole('dialog', { name: /is still running/ });
	await expect(ask.getByRole('button', { name: 'Keep it running' })).toBeFocused();
	// Cancel changes nothing.
	await page.keyboard.press('Escape');
	await expect(panes(page)).toHaveCount(3);
	await more(page, 'Close pane');
	await expect(ask).toBeVisible();
	await page.keyboard.press('Enter');
	await expect(panes(page)).toHaveCount(2);
	await expect(unseen(page)).toHaveText('1 running, not open');
	expect(await calls(page, 'pty_kill')).toEqual([]);

	// It is in the + menu too, and opens as it was, without a second attach.
	const attached = (await calls(page, 'pty_attach_begin')).length;
	await focused(page).getByRole('button', { name: 'New tab' }).click();
	const list = page.getByRole('group', { name: 'Running, not open here' });
	await list.getByRole('option').click();
	await expect(terminals(page)).toHaveCount(1);
	await expect(unseen(page)).toHaveCount(0);
	expect((await calls(page, 'pty_attach_begin')).length).toBe(attached);
});

test('"End it" ends that one, for a person and not for a script', async ({ page }) => {
	await boot(page);
	await twoTerminals(page);
	await more(page, 'Close pane');
	const end = page.getByRole('dialog').getByRole('button', { name: 'End it' });
	// What an agent's click over the bridge is.
	await end.evaluate((b: HTMLButtonElement) => b.click());
	await expect(page.getByRole('dialog')).toBeVisible();
	expect(await calls(page, 'pty_kill')).toEqual([]);
	await end.click();
	await expect(panes(page)).toHaveCount(2);
	await expect.poll(async () => (await calls(page, 'pty_kill')).length).toBe(1);
});

test('one question for a whole pane', async ({ page }, testInfo) => {
	await boot(page);
	await more(page, 'Split right');
	for (let left = 2; left > 0; left--) {
		await unseen(page).click();
		await page
			.getByRole('dialog', { name: 'Running, not open here' })
			.getByRole('button', { name: /^Open / })
			.first()
			.click();
	}
	const before = await page.locator('[data-focused="true"]').getByRole('tab').count();
	expect(before).toBe(2);
	await more(page, 'Close pane');
	const ask = page.getByRole('dialog');
	await expect(ask).toContainText('2 of these are still running');
	await expect(ask.getByRole('listitem')).toHaveCount(2);
	await shot(page, testInfo, 'panes-closing-many.png');
	await ask.getByRole('button', { name: 'Cancel' }).click();
	await expect(page.locator('[data-focused="true"]').getByRole('tab')).toHaveCount(2);
	await more(page, 'Close pane');
	await expect(ask).toBeVisible();
	await page.keyboard.press('Enter');
	await expect(panes(page)).toHaveCount(1);
	await expect(unseen(page)).toHaveText('2 running, not open');
	expect(await calls(page, 'pty_kill')).toEqual([]);
});

test('an agent’s close over the bridge ends nothing and is told so', async ({ page }) => {
	await boot(page);
	await twoTerminals(page);
	await emitHostEvent(page, 'iyke:close', { request_id: 'r1', pane_id: null });
	await expect(panes(page)).toHaveCount(2);
	await expect.poll(async () => (await calls(page, 'iyke_close_done')).length).toBe(1);
	const [said] = await calls(page, 'iyke_close_done');
	expect(said.requestId).toBe('r1');
	expect(said.result).toMatchObject({ ok: true, ended: [], unsaved: [] });
	expect(said.result.still_running).toHaveLength(1);
	expect(await calls(page, 'pty_kill')).toEqual([]);
	await expect(unseen(page)).toHaveText('1 running, not open');
	await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('a narrow window shows one pane, and all of them when there is room', async ({
	page,
}, testInfo) => {
	await boot(page);
	await twoTerminals(page);
	const kills = await calls(page, 'pty_kill');
	await page.setViewportSize({ width: 860, height: 700 });
	await expect(inView(page)).toHaveCount(1);
	await shot(page, testInfo, 'panes-narrow.png');
	const wide = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
	expect(wide).toBe(true);
	await page.getByRole('button', { name: 'Show all 3 panes' }).click();
	await expect(inView(page)).toHaveCount(3);
	await page.setViewportSize({ width: 1440, height: 900 });
	await expect(inView(page)).toHaveCount(3);
	await page.setViewportSize({ width: 860, height: 700 });
	await expect(inView(page)).toHaveCount(1);
	expect(await calls(page, 'pty_kill')).toEqual(kills);
});

test('a menu’s "End session" takes a person’s key or click, not the bridge’s', async ({ page }) => {
	await boot(page);
	await page.goto('/chi', { waitUntil: 'domcontentloaded' });
	const seat = page.getByRole('main').getByText('@lead', { exact: true }).first();
	await expect(seat).toBeVisible({ timeout: 60_000 });
	const open = async () => {
		await seat.click({ button: 'right' });
		await expect(page.getByRole('menuitem', { name: 'End session' })).toBeVisible();
	};
	await open();
	await emitHostEvent(page, 'iyke://click', { request_id: 'c1', text: 'End session' });
	await expect.poll(async () => (await calls(page, 'iyke_action_done')).length).toBe(1);
	expect((await calls(page, 'iyke_action_done'))[0].result).toMatchObject({
		matched: false,
		error: expect.stringContaining('Only a person'),
	});
	expect(await calls(page, 'pty_kill')).toEqual([]);
	await page.getByRole('menuitem', { name: 'End session' }).focus();
	await page.keyboard.press('Enter');
	await expect.poll(async () => (await calls(page, 'pty_kill')).length).toBe(1);
});
