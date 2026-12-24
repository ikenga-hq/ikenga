// Files are other people's. Looking at one runs nothing and calls nobody.

import path from 'node:path';
import { crc32 } from 'node:zlib';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import * as XLSX from 'xlsx';
import {
	installTauriMock,
	MOCK_SEAT_PROJECT,
	type MockResponses,
	seatResponses,
	seatTerminalResponses,
	setMockResponse,
} from './fixtures/tauri-mock';

const at = (p: string) => `${MOCK_SEAT_PROJECT.root_path}/${p}`;

/** Opens `name` with these bytes. What the page asked of `e.example` comes back. */
async function open(
	page: Page,
	name: string,
	bytes: Buffer,
	mime: string,
	host: MockResponses = {}
) {
	const asked: string[] = [];
	// Counted as they leave: the mock's own rule for the network answers them.
	page.on('request', (r) => {
		if (new URL(r.url()).hostname === 'e.example') asked.push(r.url());
	});
	await installTauriMock(page, {
		responses: {
			...seatResponses(),
			...seatTerminalResponses(),
			chi_list: [],
			project_artifacts_walk: [],
			notifications_list: [],
			git_status: null,
			fs_stat: { size: bytes.length, isDir: false, modifiedMs: 0, mime },
			fs_mime: mime,
			fs_read: { bytes: [...bytes], mime, print: 'x' },
			...host,
		},
	});
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	const bar = page.getByRole('textbox', { name: 'Address' });
	await expect(bar).toBeVisible({ timeout: 60_000 });
	await bar.fill(at(name));
	await bar.press('Enter');
	return asked;
}
const ran = (page: Page) =>
	page.evaluate(() => Object.keys(window).filter((k) => k.startsWith('__ran')));

/** Whatever it would load or run has had the time to; then: nothing did. */
async function quiet(page: Page, asked: string[]) {
	await page.evaluate(() => new Promise((r) => requestIdleCallback(() => setTimeout(r, 500))));
	expect(await ran(page)).toEqual([]);
	expect(asked).toEqual([]);
	expect(new URL(page.url()).hostname).not.toBe('e.example');
	// The window looks as it did.
	expect(await page.evaluate(() => getComputedStyle(document.body).outlineStyle)).toBe('none');
	expect(await page.evaluate(() => document.baseURI)).not.toContain('e.example');
}

const run = (n: string) => `window.top.__ran_${n}=1`;
const HOSTILE = `# Read me

<iframe srcdoc="<script>${run('srcdoc')}</script>"></iframe>

<iframe src="https://e.example/frame"></iframe>

<iframe src="javascript:${run('frame')}"></iframe>

<script>${run('script')}</script>

<img src="x.png" onerror="${run('onerror')}">

<object data="https://e.example/object"></object>

<embed src="https://e.example/embed">

<base href="https://e.example/base/">

<meta http-equiv="refresh" content="0;url=https://e.example/refresh">

<link rel="stylesheet" href="https://e.example/css">

<style>body{outline:3px solid red;background:url(https://e.example/bg)} h1{display:none}</style>

<video src="https://e.example/film" poster="https://e.example/poster" autoplay></video>

<svg onload="${run('svg')}"><image href="https://e.example/svg"/><foreignObject><iframe srcdoc="<script>${run('foreign')}</script>"></iframe></foreignObject><script>${run('svgscript')}</script></svg>

<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=${run('math')}&gt;"></mglyph></table></mtext></math>

<details open ontoggle="${run('toggle')}"><summary>More</summary>details</details>

<form action="https://e.example/form"><button>Send</button></form>

<p style="position:fixed;inset:0" class="fixed inset-0" id="root">cover</p>

<a href="java&#115;cript:${run('entity')}">one</a> <a href="java&#9;script:${run('tab')}">two</a>
<a href=" javascript:${run('space')}">three</a> [four](javascript:${run('md')})

\`\`\`html
<img src="https://e.example/fence" onerror="${run('fence')}">
\`\`\`

The end, <kbd>Ctrl</kbd> and all.
`;

test('a Markdown file runs nothing, frames nothing and covers nothing', async ({ page }) => {
	const asked = await open(page, 'README.md', Buffer.from(HOSTILE), 'text/markdown');
	const doc = page.getByRole('article').filter({ hasText: 'The end' });
	await expect(doc.getByRole('heading', { name: 'Read me' })).toBeVisible();
	await expect(doc.locator('kbd')).toHaveText('Ctrl');
	await expect(
		doc.locator('iframe, script, object, embed, link, style, base, meta, video, form, math, #root')
	).toHaveCount(0);
	await expect(doc.getByText('cover')).not.toHaveCSS('position', 'fixed');
	for (const name of ['one', 'two', 'three', 'four']) {
		const link = doc.getByText(name, { exact: true });
		await expect(link).toBeVisible();
		expect(await link.getAttribute('href'), name).toBeFalsy();
	}
	await quiet(page, asked);

	// Nor beside the text while it is edited.
	await page.getByRole('button', { name: 'Edit', exact: true }).click();
	await expect(page.locator('.cm-content')).toBeVisible();
	await expect(page.getByRole('article').locator('iframe, style, object')).toHaveCount(0);
	await quiet(page, asked);
});

test('code and drawings are shown, not run', async ({ page }) => {
	const code = `const a = '<img src="https://e.example/code" onerror="${run('code')}">';\n`;
	let asked = await open(page, 'a.ts', Buffer.from(code), 'text/x-typescript');
	await expect(page.getByRole('main')).toContainText('e.example/code');
	await quiet(page, asked);

	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" onload="${run('svg')}"><script>${run('script')}</script><image href="https://e.example/svg" width="9" height="9"/><rect width="80" height="80" fill="teal"/></svg>`;
	asked = await open(page, 'a.svg', Buffer.from(svg), 'image/svg+xml');
	const img = page.getByRole('main').locator('img[src^="blob:"]');
	await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(80);
	await quiet(page, asked);

	const csv = `Name,Note\n<img src="https://e.example/csv">,"<iframe srcdoc=""x""></iframe>"\n`;
	asked = await open(page, 'a.csv', Buffer.from(csv), 'text/csv');
	await expect(page.getByRole('cell', { name: /e\.example\/csv/ })).toBeVisible();
	await quiet(page, asked);
});

/** A zip with these files, not compressed: a .docx is one. */
function zip(files: Record<string, string>): Buffer {
	const parts: Buffer[] = [];
	const list: Buffer[] = [];
	let at = 0;
	for (const [name, text] of Object.entries(files)) {
		const data = Buffer.from(text);
		const head = Buffer.alloc(30);
		head.writeUInt32LE(0x04034b50, 0);
		head.writeUInt16LE(20, 4);
		head.writeUInt32LE(crc32(data), 14);
		head.writeUInt32LE(data.length, 18);
		head.writeUInt32LE(data.length, 22);
		head.writeUInt16LE(name.length, 26);
		const entry = Buffer.alloc(46);
		entry.writeUInt32LE(0x02014b50, 0);
		entry.writeUInt16LE(20, 4);
		head.copy(entry, 6, 4, 30);
		entry.writeUInt32LE(at, 42);
		parts.push(head, Buffer.from(name), data);
		list.push(entry, Buffer.from(name));
		at += 30 + name.length + data.length;
	}
	const all = Buffer.concat(list);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(Object.keys(files).length, 8);
	end.writeUInt16LE(Object.keys(files).length, 10);
	end.writeUInt32LE(all.length, 12);
	end.writeUInt32LE(at, 16);
	return Buffer.concat([...parts, all, end]);
}

test('a Word document’s links and pictures from elsewhere stay away', async ({ page }) => {
	const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
	const pkg = 'http://schemas.openxmlformats.org/package/2006';
	const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
	const doc = zip({
		'[Content_Types].xml': `<Types xmlns="${pkg}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
		'_rels/.rels': `<Relationships xmlns="${pkg}/relationships"><Relationship Id="r1" Type="${rel}/officeDocument" Target="word/document.xml"/></Relationships>`,
		'word/_rels/document.xml.rels': `<Relationships xmlns="${pkg}/relationships"><Relationship Id="a" Type="${rel}/hyperlink" Target="javascript:${run('word')}" TargetMode="External"/><Relationship Id="b" Type="${rel}/hyperlink" Target="https://e.example/ok" TargetMode="External"/></Relationships>`,
		'word/document.xml': `<w:document xmlns:w="${word}" xmlns:r="${rel}"><w:body><w:p><w:r><w:t>&lt;img src="https://e.example/word" onerror="${run('text')}"&gt;</w:t></w:r></w:p><w:p><w:hyperlink r:id="a"><w:r><w:t>bad</w:t></w:r></w:hyperlink></w:p><w:p><w:hyperlink r:id="b"><w:r><w:t>good</w:t></w:r></w:hyperlink></w:p></w:body></w:document>`,
	});
	const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
	const asked = await open(page, 'a.docx', doc, mime);
	const body = page.locator('[data-state="docx-ready"]');
	await expect(body).toContainText('e.example/word', { timeout: 30_000 });
	await expect(body.locator('img')).toHaveCount(0);
	await expect(body.locator('a').filter({ hasText: 'good' })).toHaveAttribute('href', /ok$/);
	expect(await body.locator('a').filter({ hasText: 'bad' }).getAttribute('href')).toBeNull();
	await quiet(page, asked);
});

/** A one-page PDF that says `text`. */
function pdf(text: string): Buffer {
	const body = `BT /F1 12 Tf 40 700 Td (${text}) Tj ET`;
	const objects = [
		'<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >> >>',
		'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
		'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
		`<< /Length ${body.length} >>\nstream\n${body}\nendstream`,
		'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
	];
	let out = '%PDF-1.4\n';
	const from = objects.map((o, i) => {
		const start = out.length;
		out += `${i + 1} 0 obj\n${o}\nendobj\n`;
		return `${String(start).padStart(10, '0')} 00000 n \n`;
	});
	const xref = out.length;
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${from.join('')}`;
	out += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
	return Buffer.from(out, 'latin1');
}

test('finding in a PDF marks its text, and the text stays text', async ({ page }) => {
	const text = "needle <img src=https://e.example/a onerror='window.__ran_pdf=1'> needle";
	const asked = await open(page, 'report.pdf', pdf(text), 'application/pdf');
	const layer = page.locator('.textLayer');
	await expect(layer).toContainText('needle', { timeout: 30_000 });
	await page.getByPlaceholder('Find in page…').fill('needle');
	await expect(layer.locator('mark')).toHaveCount(2);
	await expect(layer).toContainText('<img src=');
	await expect(layer.locator('img')).toHaveCount(0);
	await quiet(page, asked);
});

async function theme(page: Page, mode: string) {
	await page.emulateMedia({ colorScheme: mode as 'dark', reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
	}, mode);
}
async function shot(page: Page, info: TestInfo, name: string) {
	const dir = process.env.VIEWERS_SCREENSHOT_DIR;
	await page
		.getByRole('main')
		.screenshot({ path: dir ? path.join(dir, `${name}.png`) : info.outputPath(`${name}.png`) });
}
const fails = (why: string) => ({ __error: `fs_read: ${why}` });

for (const mode of ['dark', 'light']) {
	test(`a file that can’t be shown says why, and what to do (${mode})`, async ({ page }, info) => {
		await theme(page, mode);
		const host = { fs_read: fails('read failed: file_in_use: in use (os error 32)') };
		await open(page, 'report.pdf', Buffer.from(''), 'application/pdf', host);
		const plate = page.getByRole('region', { name: 'report.pdf' });
		await expect(plate).toContainText('Another program is using this file');
		await shot(page, info, `viewer-in-use-${mode}`);
		// Closed there, and looked at again from the keyboard.
		await setMockResponse(page, 'fs_read', { bytes: [...pdf('Lagos')], mime: 'application/pdf' });
		await plate.getByRole('button', { name: 'Try again' }).press('Enter');
		await expect(page.locator('.textLayer')).toContainText('Lagos', { timeout: 30_000 });
	});

	test(`one that is kept online is downloaded only when asked (${mode})`, async ({ page }, info) => {
		await theme(page, mode);
		const host = { fs_read: fails(`file_online_only: ${12 * 1024 * 1024}`) };
		await open(page, 'plan.md', Buffer.from(''), 'text/markdown', host);
		const plate = page.getByRole('region', { name: 'plan.md' });
		await expect(plate).toContainText('This file isn’t on this computer');
		await expect(plate).toContainText('downloads it (12 MB)');
		await shot(page, info, `viewer-online-${mode}`);
		await setMockResponse(page, 'fs_read', {
			bytes: [...Buffer.from('# The plan')],
			mime: 'text/markdown',
			print: 'x',
		});
		await plate.getByRole('button', { name: 'Download and open' }).click();
		await expect(page.getByRole('heading', { name: 'The plan' })).toBeVisible();
	});

	test(`pictures from the internet wait for a word (${mode})`, async ({ page }, info) => {
		await theme(page, mode);
		const file = `# Shop

![build](https://e.example/build.svg) ![licence](https://e.example/licence.svg)
<img src="https://elsewhere.invalid/logo.png" alt="logo" width="80">

Settles splits to the cent.
`;
		const asked = await open(page, 'README.md', Buffer.from(file), 'text/markdown');
		const doc = page.getByRole('main');
		await expect(doc.getByText(/^3 pictures from e\.example and 1 other place/)).toBeVisible();
		await expect(doc.getByText('licence', { exact: true })).toBeVisible();
		await quiet(page, asked);
		await shot(page, info, `viewer-pictures-${mode}`);
		await doc.getByRole('button', { name: 'Show pictures' }).click();
		await expect.poll(() => asked.length).toBe(2);
		await expect(doc.getByText(/aren’t shown/)).toHaveCount(0);
	});
}

test('settings with comments are shown as text, and a JSON tree isn’t made up', async ({ page }) => {
	const file = '{\n  // for the tests\n  "strict": true,\n}\n';
	await open(page, 'tsconfig.json', Buffer.from(file), 'application/json');
	const doc = page.getByRole('main');
	await expect(doc).toContainText('Shown as text: it isn’t plain JSON.');
	await expect(doc).toContainText('// for the tests');
});

test('text drawn anywhere else fetches no picture either', async ({ page }) => {
	const asked = await open(page, 'a.txt', Buffer.from('a'), 'text/plain');
	await page.route('https://api.github.com/**', (route) =>
		route.fulfill({
			headers: { 'access-control-allow-origin': '*' },
			json: [
				{
					tag_name: 'v9.9.9',
					published_at: '2026-12-01T00:00:00Z',
					body: 'New: ![a chart](https://e.example/?what-it-read)',
					html_url: '',
				},
			],
		})
	);
	const bar = page.getByRole('textbox', { name: 'Address' });
	await bar.fill('/settings/about');
	await bar.press('Enter');
	const entry = page.getByRole('main').locator('details').filter({ hasText: 'v9.9.9' });
	await entry.locator('summary').click({ timeout: 60_000 });
	await expect(entry.getByText('New:')).toBeVisible();
	await quiet(page, asked);
	await expect(entry.getByText('a chart')).toBeVisible();
});

test('long code is all there to copy, and is coloured where it is looked at', async ({ page }) => {
	const lines = Array.from({ length: 3000 }, (_, i) => (i % 9 ? `const n${i} = '${i}';` : ''));
	const file = `${lines.join('\n')}\n`;
	await open(page, 'long.ts', Buffer.from(file), 'text/x-typescript');
	const text = page.getByRole('document', { name: 'File text' });
	const word = (w: string) => text.locator('span', { hasText: new RegExp(`^${w}$`) }).first();
	await expect(word("'1'")).toHaveCSS('color', 'rgb(158, 203, 255)');
	// What is out of sight is there as text, and costs nothing more.
	expect(await text.locator('span').count()).toBeLessThan(6000);
	const copied = await page.evaluate(() => {
		const all = document.querySelector('[aria-label="File text"]') as HTMLElement;
		getSelection()?.selectAllChildren(all);
		return getSelection()?.toString() ?? '';
	});
	expect(copied.replace(/\n$/, '')).toBe(lines.join('\n'));
	await text.focus();
	await page.keyboard.press('End');
	await expect(word("'2999'")).toHaveCSS('color', 'rgb(158, 203, 255)');
	await expect(word("'2999'")).toBeInViewport();
});

test('a workbook opens a sheet at a time, and all of its rows can be reached', async ({ page }) => {
	const book = XLSX.utils.book_new();
	const rows = (name: string, n: number) => Array.from({ length: n }, (_, i) => [`${name} ${i}`]);
	XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows('May', 2500)), 'May');
	XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows('June', 3)), 'June');
	const bytes = Buffer.from(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
	const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
	await open(page, 'splits.xlsx', bytes, mime);
	const main = page.getByRole('main');
	await expect(main.getByText('First 2,000 of 2,500 rows')).toBeVisible();
	await main.getByRole('button', { name: 'Show more' }).click();
	await expect(main.getByRole('cell', { name: 'May 2499' })).toBeAttached();
	await expect(main.getByText(/^First /)).toHaveCount(0);
	await main.getByRole('button', { name: 'June' }).click();
	await expect(main.getByRole('cell', { name: 'June 2' })).toBeVisible();
	await expect(main.getByRole('cell', { name: 'May 1', exact: true })).toHaveCount(0);
});

test('a list of a hundred thousand is drawn in parts', async ({ page }) => {
	const list = JSON.stringify(Array.from({ length: 100_000 }, (_, i) => ({ i })));
	await open(page, 'list.json', Buffer.from(list), 'application/json');
	const more = page.getByRole('button', { name: 'Show 500 more of 100,000' });
	await expect(more).toBeVisible();
	await more.press('Enter');
	await expect(page.getByRole('button', { name: '"999"' })).toBeAttached();
});
