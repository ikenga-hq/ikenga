// Editing one page in the studio, with the page's real script in a real frame.
// The disk is here, outside the page, so that it outlives a reload.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import {
	COMPLETED_ONBOARDING,
	emitHostEvent,
	installTauriMock,
	invokedCommands,
	type MockResponses,
	seatResponses,
	seatTerminalResponses,
	setMockResponse,
} from './fixtures/tauri-mock';

const DIR = '/home/e2e/label-ops';
const PATH = `${DIR}/pulse.html`;
const PORT = 47821;
const BRIDGE = readFileSync('src-tauri/resources/artifact-iframe-bridge.js', 'utf8');
const html = (h1 = 'Splits needing review', p = 'Checked at 14:02') =>
	`<!DOCTYPE html>\n<html><head><title>Pulse</title></head><body style="font:20px sans-serif"><h1>${h1}</h1><p>${p}</p><div id="n"></div><script>document.getElementById('n').textContent = 'Drawn'</script></body></html>\n`;

const V2 = `${DIR}/pulse-v2.html`;
const LAYOUT = {
	version: 1,
	root: {
		type: 'leaf',
		id: 'pane-1',
		tabs: [
			{ kind: 'artifact-studio', path: PATH, density: 'loupe' },
			{ kind: 'route', path: '/todos' },
		],
		activeTabIdx: 0,
	},
	focusedId: 'pane-1',
	closedHistory: [],
};

async function boot(page: Page, more: MockResponses = {}) {
	const disk = { [PATH]: html() } as Record<string, string>;
	await installTauriMock(page, {
		responses: {
			onboarding_state: COMPLETED_ONBOARDING,
			viewer_serve: { url: '/v/', root: DIR, token: 't' },
			viewer_port: PORT,
			comment_list: [],
			fs_watch: 'w',
			'plugin:sql|select': {
				__byArg: {
					key: 'values',
					values: { '["workspace.pane-tree"]': [{ value: JSON.stringify(LAYOUT) }] },
					fallback: [],
				},
			},
			...more,
		},
	});
	const drafts = new Map<string, string>();
	await page.exposeFunction('e2eDraft', (token: string | null, text: string | null) => {
		const t = token ?? `draft-${drafts.size + 1}`;
		if (token && !drafts.has(token)) return null;
		if (text !== null) drafts.set(t, text);
		return { token: t, url: `/${t}/` };
	});
	await page.exposeFunction('e2eRead', (p: string) => disk[p] ?? null);
	await page.exposeFunction('e2eWrite', (p: string, bytes: number[]) => {
		disk[p] = Buffer.from(bytes).toString('utf8');
	});
	await page.exposeFunction('e2eRename', (from: string, toName: string) => {
		const to = `${DIR}/${toName}`;
		if (disk[to] !== undefined) return null;
		disk[to] = disk[from] as string;
		delete disk[from];
		return to;
	});
	await page.addInitScript(() => {
		// biome-ignore lint/suspicious/noExplicitAny: the mock's own seam
		const w = window as any;
		if (!w.__TAURI_INTERNALS__) return;
		const invoke = w.__TAURI_INTERNALS__.invoke;
		// biome-ignore lint/suspicious/noExplicitAny: as above
		w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
			if (cmd === 'fs_read') {
				const s = await w.e2eRead(args.path);
				if (s === null) throw new Error(`not found: ${args.path}`);
				return { bytes: Array.from(new TextEncoder().encode(s)), mime: 'text/html' };
			}
			if (cmd === 'fs_write') return w.e2eWrite(args.path, args.bytes);
			if (cmd === 'fs_rename') {
				const to = await w.e2eRename(args.from, args.toName);
				if (to === null) throw new Error('destination exists');
				return to;
			}
			if (cmd === 'viewer_draft') {
				const made = await w.e2eDraft(args.token, args.text);
				if (made === null) throw new Error('That preview has ended.');
				return made;
			}
			return invoke(cmd, args);
		};
	});
	await page.route(`http://localhost:${PORT}/**`, (route) => {
		const [token, name] = new URL(route.request().url()).pathname.split('/').slice(-2);
		return route.fulfill({
			contentType: 'text/html; charset=utf-8',
			body: (drafts.get(token ?? '') ?? disk[`${DIR}/${name}`])?.replace(
				'<head>',
				() => `<head><script>${BRIDGE}</script>`
			),
		});
	});
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	const frame = page.frameLocator('iframe[data-artifact-frame]');
	await expect(frame.getByRole('heading')).toBeVisible({ timeout: 60_000 });
	const changed = () =>
		emitHostEvent(page, 'fs://w', { kind: 'modify', path: PATH, paths: [PATH] });
	return { disk, frame, changed };
}

/** On a tab's name: its pin and close buttons fill the rest. */
const BY_NAME = { position: { x: 20, y: 12 } };
const textMode = (page: Page) => page.getByRole('button', { name: 'Edit text' }).click();
const unsaved = (page: Page) => page.getByRole('status', { name: 'Unsaved changes' });
const save = (page: Page) => page.getByRole('button', { name: 'Save', exact: true }).click();

test('typing on the page waits for Save, and an agent’s save doesn’t take it away', async ({
	page,
}) => {
	const { disk, frame, changed } = await boot(page);
	await textMode(page);
	await frame.getByRole('heading').click();
	await page.keyboard.press('ControlOrMeta+a');
	await page.keyboard.type('Splits to check');
	await page.keyboard.press('Enter');
	await page.keyboard.type('today');
	await expect(unsaved(page)).toBeVisible();
	expect(disk[PATH]).toBe(html());

	disk[PATH] = html(undefined, 'Checked today at 14:06');
	await changed();
	await expect(page.getByText(/Nothing of yours is lost/)).toBeVisible();
	await page.waitForTimeout(300);
	await expect(frame.getByRole('heading')).toContainText('Splits to check');

	await page.getByRole('button', { name: 'Discard mine' }).click();
	await expect(frame.getByText('Checked today at 14:06')).toBeVisible();
	await expect(frame.getByRole('heading')).toHaveText('Splits needing review');
	await expect(unsaved(page)).toHaveCount(0);

	// The page loaded again, and still takes edits.
	await frame.getByRole('heading').click();
	await page.keyboard.press('ControlOrMeta+a');
	await page.keyboard.type('Mine');
	await save(page);
	await expect.poll(() => disk[PATH]).toContain('<h1>Mine</h1>');
	expect(disk[PATH]).toContain('Checked today at 14:06');
	await expect(unsaved(page)).toHaveCount(0);
});

/** Load the page again, and say yes to its "leave?". Now and then the browser
 *  closes that question itself, with "stay", some 15 ms after it asked and before
 *  anyone can answer. The page is still there then, so it is asked again. */
async function restart(page: Page) {
	page.on('dialog', (d) => void d.accept().catch(() => {}));
	await expect(() => page.reload({ waitUntil: 'domcontentloaded', timeout: 5_000 })).toPass({
		timeout: 40_000,
	});
}

test('half-typed text is there after another tab, and after a restart', async ({ page }) => {
	const { disk, frame, changed } = await boot(page);
	await textMode(page);
	await frame.getByText('Checked at 14:02').click();
	await page.keyboard.press('ControlOrMeta+a');
	await page.keyboard.type('Half a sen');
	await page.getByRole('tab', { name: /^todos/ }).click(BY_NAME);
	await expect(page.locator('iframe[data-artifact-frame]')).toHaveCount(0);
	await page.getByRole('tab', { name: /pulse.html/ }).click(BY_NAME);
	await expect(page.getByText('Your unsaved edits are back.')).toBeVisible();
	await expect(frame.getByText('Half a sen')).toBeVisible();

	await restart(page);
	await expect(page.getByText('Your unsaved edits are back.')).toBeVisible({ timeout: 60_000 });
	await expect(frame.getByText('Half a sen')).toBeVisible();
	expect(disk[PATH]).toBe(html());
	await save(page);
	await expect.poll(() => disk[PATH]).toContain('<p>Half a sen</p>');
	// The host reports our own write like any other: the page then shows it.
	await changed();
	await expect(frame.getByText('Half a sen')).toBeVisible();
});

test('an edit under Code is on the page before it is saved, which stays where it was scrolled to', async ({
	page,
}) => {
	const { disk, frame, changed } = await boot(page);
	// On a line of its own: Home goes to where the editor broke the line, and that
	// depends on the machine's fonts.
	const long = html(undefined, 'Checked at 14:02</p><div style="height:3000px"></div>\n<p>The end');
	disk[PATH] = long;
	await changed();
	await expect(frame.getByText('The end')).toBeAttached();
	await frame.getByText('The end').scrollIntoViewIfNeeded();
	// The page says where it is a moment after it was scrolled.
	await page.waitForTimeout(300);
	const scrolledTo = () => frame.locator('html').evaluate(() => window.scrollY);
	const place = await scrolledTo();
	expect(place).toBeGreaterThan(1000);

	await page.getByRole('tab', { name: 'Code' }).click();
	await page.locator('.cm-content').getByText('The end').dblclick();
	await page.keyboard.press('Home');
	await page.keyboard.type('<p>Typed under Code</p>');
	await expect(frame.getByText('Typed under Code')).toBeVisible();
	await expect.poll(scrolledTo).toBe(place);
	expect(disk[PATH]).toBe(long);
	const attrs = page.locator('iframe[data-artifact-frame]');
	await expect(attrs).toHaveAttribute('sandbox', 'allow-scripts');

	await save(page);
	await expect.poll(() => disk[PATH]).toContain('Typed under Code');
	await changed();
	await expect(attrs).toHaveAttribute('src', /\/v\/pulse\.html$/);
	await expect.poll(scrolledTo).toBe(place);
});

test('text a script drew can’t be saved in the file: it says so and keeps it', async ({ page }) => {
	const { disk, frame } = await boot(page);
	await textMode(page);
	await frame.getByText('Drawn').click();
	await page.keyboard.press('End');
	await page.keyboard.type(' by hand');
	await page.keyboard.press('ControlOrMeta+Enter');
	await expect(page.getByText(/couldn’t be put in the file/)).toContainText('Drawn by hand');
	expect(disk[PATH]).toBe(html());
});

const COMMENTS = [
	{
		id: 11,
		selector: 'p',
		text: 'Show the date, not only the time',
		status: 'open',
		sink: 'terminal',
	},
	{ id: 12, selector: '#gone', text: 'Needs a unit', status: 'in_progress', sink: 'terminal' },
	{
		id: 13,
		selector: 'h1',
		text: 'Show only this week’s releases',
		status: 'resolved',
		sink: 'chi',
	},
	{ id: 14, selector: 'h1', text: 'Say what kind of splits', status: 'open', sink: null },
].map((c) => ({
	artifactPath: PATH,
	screenshotPath: null,
	positionX: 0,
	positionY: 0,
	threadId: null,
	openingSessionId: null,
	createdAt: Date.now() - 600_000,
	acknowledgedAt: null,
	resolvedAt: null,
	...c,
}));

test('comments: numbers on the page match the list, and a click on the page makes one', async ({
	page,
}) => {
	const { frame } = await boot(page, {
		comment_list: COMMENTS,
		comment_create: { ...COMMENTS[0], id: 15 },
		pin_screenshot_write: '/shot.png',
		comment_route: { sink: 'clipboard', clipboard_text: 'x', comment: COMMENTS[0] },
	});
	const studio = page.getByTestId('studio');
	await expect(studio.getByText('3 open, 1 done')).toBeVisible();
	await expect(
		studio.getByText('Being worked on. Its part isn’t on the page any more.')
	).toBeVisible();
	const one = page.getByRole('button', { name: 'Comment 1: Show the date, not only the time' });
	await expect(one).toBeVisible();
	await one.click();
	await expect(studio.getByRole('button', { name: 'Mark as done' })).toBeVisible();

	await page.getByRole('button', { name: 'Comment', exact: true }).click();
	await frame.getByRole('heading').click();
	const card = page.getByRole('dialog', { name: 'Comment on “Splits needing review”' });
	await expect(card).toBeVisible();
	// It has the keyboard by itself; a key pressed before that goes elsewhere.
	await expect(card.getByRole('textbox')).toBeFocused();
	await page.keyboard.type('Bigger');
	await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
	await card.getByRole('button', { name: 'Copy' }).click();
	await expect(card).toHaveCount(0);
	const made = (await invokedCommands(page)).find((c) => c.cmd === 'comment_create');
	expect(made?.args).toMatchObject({ selector: expect.stringContaining('h1'), text: 'Bigger' });
});

test('narrow: the page and the tabs take turns, and nothing runs off the side', async ({
	page,
}) => {
	await page.setViewportSize({ width: 760, height: 800 });
	await boot(page, { comment_list: COMMENTS });
	const studio = page.getByTestId('studio');
	const list = studio.getByText('3 open, 1 done');
	await expect(list).toBeHidden();
	await studio.getByRole('button', { name: 'Comments and more' }).click();
	await expect(list).toBeVisible();
	expect(await studio.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
	await studio.getByRole('button', { name: 'Show the page' }).click();
	await expect(page.locator('iframe[data-artifact-frame]')).toBeVisible();
});

/** @lead runs Claude in a terminal, and asks to run a command. */
function lead(): MockResponses {
	const terminals = seatTerminalResponses();
	const made = { ...COMMENTS[0], id: 14, status: 'open', sink: null };
	// biome-ignore lint/suspicious/noExplicitAny: the fixture's own nested shape
	const stored = (terminals['plugin:sql|select'] as any).__byArg.values;
	return {
		...seatResponses(),
		...terminals,
		'plugin:sql|select': {
			__byArg: {
				key: 'values',
				values: { ...stored, '["workspace.pane-tree"]': [{ value: JSON.stringify(LAYOUT) }] },
				fallback: [],
			},
		},
		pty_foreground_snapshot: { 'e2e-pty-3': { name: 'claude', pid: 1 } },
		notifications_list: { __byArg: { key: 'needsYou', values: { true: [ASKING] }, fallback: [] } },
		comment_list: COMMENTS,
		comment_create: made,
		comment_get: made,
	};
}
const ASKING = {
	id: 1,
	kind: 'permission',
	title: 'claude wants to run a command',
	body: '',
	source: 'iyke.hooks',
	dedupeKey: null,
	count: 1,
	createdAt: Date.now() - 120_000,
	updatedAt: Date.now() - 120_000,
	readAt: null,
	resolvedAt: null,
	projectId: 'royalti-co',
	action: {
		kind: 'permission.decide',
		requestId: 'r-1',
		terminalId: 'e2e-term-3',
		ask: {
			tool: 'Bash',
			text: 'bun run db:migrate',
			clipped: false,
			says: 'Add the column this page reads.',
			cwd: '/work/royalti',
		},
	},
};

test('a comment for a session that asks you something waits for your answer, and goes with the page closed', async ({
	page,
}) => {
	await boot(page, lead());
	const studio = page.getByTestId('studio');
	await expect(studio.getByRole('tab', { name: '@lead' })).toBeVisible();
	await expect(studio.getByText('bun run db:migrate')).toBeVisible();
	const box = studio.getByLabel('Comment on the whole page');
	await box.fill('Say what kind of splits');
	await box.press('Enter');
	await expect(studio.getByText('Goes to @lead once you have answered it.')).toBeVisible();
	const routed = async () =>
		(await invokedCommands(page)).filter((c) => c.cmd === 'comment_route').map((c) => c.args);
	expect(await routed()).toEqual([]);

	await setMockResponse(page, 'comment_route', {
		sink: 'terminal',
		pty_id: 'e2e-pty-3',
		comment: COMMENTS[3],
	});
	// Its page is closed meanwhile: it goes all the same.
	await page.getByRole('tab', { name: /pulse.html/ }).click({ button: 'middle' });
	await expect(studio).toHaveCount(0);
	await setMockResponse(page, 'notifications_list', []);
	await emitHostEvent(page, 'notifications://changed', {});
	await expect
		.poll(routed, { timeout: 15_000 })
		.toEqual([expect.objectContaining({ id: 14, preferredPtyId: 'e2e-pty-3' })]);
});

for (const mode of ['dark', 'light'] as const) {
	test(`pictures (${mode})`, async ({ page }, info) => {
		const dir = process.env.STUDIO_SCREENSHOT_DIR;
		const shot = (name: string) =>
			page.screenshot({
				path: dir ? path.join(dir, `${name}-${mode}.png`) : info.outputPath(`${name}-${mode}.png`),
			});
		await page.addInitScript((m) => {
			localStorage.setItem(
				'ikenga.theme',
				JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
			);
		}, mode);
		const { frame } = await boot(page, lead());
		const studio = page.getByTestId('studio');
		await expect(studio.getByText('3 open, 1 done')).toBeVisible();
		await page.getByRole('button', { name: 'Comment', exact: true }).click();
		await frame.getByRole('heading').click();
		await expect(page.getByRole('dialog')).toBeVisible();
		await page.keyboard.type('Put this first. Missing splits hold up payment.');
		await shot('studio-comment');
		await page.keyboard.press('Escape');
		await studio.getByRole('tab', { name: 'Details' }).click();
		await page.getByRole('button', { name: /^Screen size/ }).click();
		await page.getByRole('menuitemradio', { name: /Phone/ }).click();
		await shot('studio-details');
	});
}

for (const mode of ['dark', 'light'] as const) {
	test(`changed while you were editing: both pages, from the notice (${mode})`, async ({
		page,
	}, info) => {
		await page.addInitScript((m) => {
			localStorage.setItem(
				'ikenga.theme',
				JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
			);
		}, mode);
		const { disk, frame, changed } = await boot(page, { fs_kind: 'missing' });
		await textMode(page);
		await frame.getByRole('heading').click();
		await page.keyboard.press('ControlOrMeta+a');
		await page.keyboard.type('Splits to check today');
		disk[PATH] = html(undefined, 'Checked today at 14:06');
		await changed();
		const dir = process.env.STUDIO_SCREENSHOT_DIR;
		const shot = (name: string) =>
			page.screenshot({
				path: dir ? path.join(dir, `${name}-${mode}.png`) : info.outputPath(`${name}-${mode}.png`),
			});
		await page.getByRole('button', { name: 'Show both pages' }).click();
		const both = page.getByTestId('both-pages');
		const frames = page.frameLocator('iframe[data-artifact-frame]');
		await expect(frames.nth(0).getByText('Checked today at 14:06')).toBeVisible();
		await expect(frames.nth(0).getByRole('heading')).toHaveText('Splits needing review');
		await expect(frames.nth(1).getByRole('heading')).toHaveText('Splits to check today');
		await expect(
			both.getByText('“Splits needing review” is “Splits to check today” in yours')
		).toBeVisible();
		await shot('both-pages');
		await page.setViewportSize({ width: 760, height: 800 });
		expect(await both.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
		await shot('both-pages-narrow');
		await page.setViewportSize({ width: 1440, height: 900 });

		// Saved again meanwhile: that is what is shown, and still nothing is decided.
		disk[PATH] = html(undefined, 'Checked today at 14:09');
		await changed();
		await expect(frames.nth(0).getByText('Checked today at 14:09')).toBeVisible();
		await page.getByRole('button', { name: 'Hide both pages' }).click();
		await expect(frame.getByRole('heading')).toHaveText('Splits to check today');
		await page.getByRole('button', { name: 'Overwrite with mine' }).click();
		await expect.poll(() => disk[PATH]).toContain('Splits to check today');
		await expect(unsaved(page)).toHaveCount(0);
	});
}

for (const mode of ['dark', 'light'] as const) {
	test(`compare: two versions, what differs, and using one (${mode})`, async ({ page }, info) => {
		await page.addInitScript((m) => {
			localStorage.setItem(
				'ikenga.theme',
				JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
			);
		}, mode);
		const entry = (path: string, modifiedMs: number) => ({
			path,
			name: path.split('/').pop(),
			isDir: false,
			size: 900,
			modifiedMs,
		});
		const { disk } = await boot(page, {
			comment_list: [],
			page_copy_keep: 'c1',
			changes_copies: [
				{
					id: 'c1',
					at: Date.now(),
					why: 'swapped',
					who: [],
					files: ['pulse.html'],
					bytes: 48_000,
					restoredAt: null,
					until: Date.now() + 59 * 86_400_000,
				},
			],
			fs_list: {
				__byArg: {
					key: 'dir',
					values: { [DIR]: [entry(PATH, Date.now()), entry(V2, Date.now() - 5_000_000)] },
					fallback: [],
				},
			},
		});
		disk[V2] = html('Splits to check', 'Checked at 14:02, in tracks');
		await page.getByTestId('studio').getByRole('button', { name: 'Compare' }).click();
		const compare = page.getByTestId('compare');
		await expect(
			compare.getByText('“Splits needing review” is “Splits to check” in pulse-v2')
		).toBeVisible();
		const frames = page.frameLocator('iframe[data-artifact-frame]');
		await expect(frames.nth(0).getByRole('heading')).toHaveText('Splits needing review');
		await expect(frames.nth(1).getByRole('heading')).toHaveText('Splits to check');
		const dir = process.env.STUDIO_SCREENSHOT_DIR;
		await page.screenshot({
			path: dir ? path.join(dir, `compare-${mode}.png`) : info.outputPath(`compare-${mode}.png`),
		});

		await compare.getByRole('button', { name: 'Use this version' }).click();
		await expect.poll(() => disk[PATH]).toContain('Splits to check');
		expect(disk[V2]).toContain('Splits needing review');
		await expect(compare.getByText(/A copy of the earlier pulse is kept/)).toBeVisible();
		await compare.getByRole('button', { name: 'Undo' }).click();
		await expect.poll(() => disk[PATH]).toContain('Splits needing review');

		await page.setViewportSize({ width: 800, height: 700 });
		expect(await compare.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
		await page.setViewportSize({ width: 1440, height: 900 });
		await compare.getByRole('button', { name: 'Close pulse-v2' }).click();
		await page.getByTestId('studio').getByRole('tab', { name: 'Details' }).click();
		const kept = page.getByRole('region', { name: 'Kept copy' });
		await expect(kept.getByRole('button', { name: 'Put it back' })).toBeVisible();
		await page.screenshot({
			path: dir
				? path.join(dir, `kept-copy-${mode}.png`)
				: info.outputPath(`kept-copy-${mode}.png`),
		});
	});
}
