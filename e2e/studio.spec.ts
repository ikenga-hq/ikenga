// Editing one page in the studio, with the page's real script in a real frame.
// The disk is here, outside the page, so that it outlives a reload.

import { readFileSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import { COMPLETED_ONBOARDING, emitHostEvent, installTauriMock } from './fixtures/tauri-mock';

const DIR = '/home/e2e/label-ops';
const PATH = `${DIR}/pulse.html`;
const PORT = 47821;
const BRIDGE = readFileSync('src-tauri/resources/artifact-iframe-bridge.js', 'utf8');
const html = (h1 = 'Splits needing review', p = 'Checked at 14:02') =>
	`<!DOCTYPE html>\n<html><head><title>Pulse</title></head><body style="font:20px sans-serif"><h1>${h1}</h1><p>${p}</p><div id="n"></div><script>document.getElementById('n').textContent = 'Drawn'</script></body></html>\n`;

async function boot(page: Page) {
	const disk = { [PATH]: html() } as Record<string, string>;
	const layout = {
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
					values: { '["workspace.pane-tree"]': [{ value: JSON.stringify(layout) }] },
					fallback: [],
				},
			},
		},
	});
	await page.exposeFunction('e2eRead', (p: string) => disk[p] ?? null);
	await page.exposeFunction('e2eWrite', (p: string, bytes: number[]) => {
		disk[p] = Buffer.from(bytes).toString('utf8');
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
			return invoke(cmd, args);
		};
	});
	await page.route(`http://localhost:${PORT}/**`, (route) =>
		route.fulfill({
			contentType: 'text/html',
			body: disk[PATH]?.replace('<head>', () => `<head><script>${BRIDGE}</script>`),
		})
	);
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	const frame = page.frameLocator('iframe[data-artifact-frame]');
	await expect(frame.getByRole('heading')).toBeVisible({ timeout: 60_000 });
	const changed = () =>
		emitHostEvent(page, 'fs://w', { kind: 'modify', path: PATH, paths: [PATH] });
	return { disk, frame, changed };
}

/** On a tab's name: its pin and close buttons fill the rest. */
const BY_NAME = { position: { x: 20, y: 12 } };
const textMode = (page: Page) => page.getByLabel('Toggle text-edit mode').click();
const unsaved = (page: Page) => page.getByRole('status', { name: 'Unsaved changes' });
const save = (page: Page) => page.getByRole('button', { name: 'Save artifact' }).click();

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
	await expect(page.getByText(/Nothing has been saved/)).toBeVisible();
	await page.waitForTimeout(300);
	await expect(frame.getByRole('heading')).toContainText('Splits to check');

	await page.getByRole('button', { name: 'Load theirs (discard my changes)' }).click();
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

	page.on('dialog', (d) => void d.accept());
	await page.reload({ waitUntil: 'domcontentloaded' });
	await expect(page.getByText('Your unsaved edits are back.')).toBeVisible({ timeout: 60_000 });
	expect(disk[PATH]).toBe(html());
	await save(page);
	await expect.poll(() => disk[PATH]).toContain('<p>Half a sen</p>');
	// The host reports our own write like any other: the page then shows it.
	await changed();
	await expect(frame.getByText('Half a sen')).toBeVisible();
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
