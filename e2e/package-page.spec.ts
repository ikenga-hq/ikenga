// A package's page, opened with the script Ikenga really puts into it (read from
// `src-tauri/src/pkg_html.rs`), in a real browser: what it can do, and what it
// can't reach.

import { readFileSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import { installTauriMock, invokedCommands, MOCK_KERNEL_STATUS } from './fixtures/tauri-mock';

const ID = 'com.e2e.demo';
const rust = readFileSync('src-tauri/src/pkg_html.rs', 'utf8');
const SHIM = rust.slice(
	rust.indexOf('<script>(function(){'),
	rust.indexOf('</script>"#;') + '</script>'.length
);

const PAGE = `<!doctype html><html><head><script>window.__ikengaPkgStorageSeed={"view":"board"};</script>${SHIM}</head><body>
<form id="f"><input id="title" aria-label="Title"><button>Add</button></form>
<ul id="list"></ul>
<button id="copy">Copy</button> <a href="https://example.com/docs">Docs</a>
<p id="view"></p><p id="reach"></p>
<script>
const $ = (id) => document.getElementById(id);
$('f').onsubmit = (e) => { e.preventDefault(); const li = document.createElement('li'); li.textContent = $('title').value; $('list').append(li); $('title').value = ''; };
$('copy').onclick = () => navigator.clipboard.writeText('from the package').then(() => { $('copy').textContent = 'Copied'; });
$('view').textContent = 'view: ' + localStorage.getItem('view');
localStorage.setItem('view', 'list');
let reach = 'nothing';
try { reach = window.parent.document.title; } catch {}
try { if (window.parent.__TAURI_INTERNALS__) reach = 'commands'; } catch {}
$('reach').textContent = 'reaches: ' + reach;
</script></body></html>`;

async function open(page: Page) {
	await installTauriMock(page, {
		responses: {
			pkg_kernel_status: {
				...MOCK_KERNEL_STATUS,
				registries: {
					...MOCK_KERNEL_STATUS.registries,
					ui_routes: {
						entries: [
							{
								pkg_id: ID,
								path: '/',
								kind: 'iframe',
								source: 'index.html',
								virtual_path: `pkg://${ID}/`,
							},
						],
					},
				},
			},
			pkg_preview_manifest: { id: ID, name: 'Demo Pkg', version: '0.0.1' },
			pkg_content_html: { html: PAGE, baseUrl: 'http://127.0.0.1:9/', token: 't' },
		},
	});
	await page.goto(`/pkg/${ID}/`);
	return page.frameLocator(`iframe[data-pkg-id="${ID}"]`);
}

test('forms, copying, links and saved state work in a package’s page', async ({
	page,
	context,
}) => {
	const pkg = await open(page);

	await pkg.getByLabel('Title').fill('First');
	await pkg.getByRole('button', { name: 'Add' }).click();
	await pkg.getByLabel('Title').fill('Second');
	await pkg.getByLabel('Title').press('Enter');
	await expect(pkg.locator('#list li')).toHaveText(['First', 'Second']);

	await pkg.locator('#copy').click();
	await expect(pkg.locator('#copy')).toHaveText('Copied');
	await context.grantPermissions(['clipboard-read']);
	await page.evaluate(() => {
		(document.activeElement as HTMLElement | null)?.blur();
		window.focus();
	});
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('from the package');

	// The link opens outside, and the page stays.
	await pkg.getByRole('link', { name: 'Docs' }).click();
	await expect
		.poll(async () => JSON.stringify(await invokedCommands(page)))
		.toContain('https://example.com/docs');
	await expect(pkg.locator('#view')).toHaveText('view: board');

	const set = (await invokedCommands(page)).filter((c) => c.cmd === 'pkg_storage_set');
	expect(set.map((c) => c.args)).toEqual([{ pkgId: ID, key: 'view', value: 'list' }]);
});

test('a package’s page can’t reach Ikenga’s own', async ({ page }) => {
	const pkg = await open(page);
	await expect(pkg.locator('#reach')).toHaveText('reaches: nothing');
});

test('state saved before the update is moved before the page starts', async ({ page }) => {
	await page.addInitScript(() => localStorage.setItem('ikenga-tasks-view', 'board'));
	const pkg = await open(page);
	await expect(pkg.locator('#view')).toHaveText('view: board');
	const order = (await invokedCommands(page))
		.map((c) => c.cmd)
		.filter((c) => c === 'pkg_storage_seed_missing' || c === 'pkg_content_html');
	expect(order[0]).toBe('pkg_storage_seed_missing');
	expect(order).toContain('pkg_content_html');
});
