// Files are other people's. Looking at one runs nothing and calls nobody.

import { createHash } from 'node:crypto';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
import * as XLSX from 'xlsx';
import {
	installTauriMock,
	invokedCommands,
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
	await expect(page.getByRole('gridcell', { name: /e\.example\/csv/ })).toBeVisible();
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

interface PdfPage {
	/** One to a line. */
	lines: string[];
	size?: [number, number];
	/** Annotations, as they are in the file. */
	links?: string[];
}

const md5 = (...parts: Buffer[]) => createHash('md5').update(Buffer.concat(parts)).digest();
function rc4(key: Buffer, data: Buffer): Buffer {
	const s = Array.from({ length: 256 }, (_, i) => i);
	for (let i = 0, j = 0; i < 256; i++) {
		j = (j + s[i] + key[i % key.length]) & 255;
		[s[i], s[j]] = [s[j], s[i]];
	}
	let [a, b] = [0, 0];
	return Buffer.from(
		data.map((d) => {
			a = (a + 1) & 255;
			b = (b + s[a]) & 255;
			[s[a], s[b]] = [s[b], s[a]];
			return d ^ s[(s[a] + s[b]) & 255];
		})
	);
}

/** A PDF with a script to run when it opens; locked when it has a password. */
function pdfOf(pages: PdfPage[], password?: string): Buffer {
	const PAD = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex');
	const id = Buffer.alloc(16, 7);
	const pad = Buffer.concat([Buffer.from(password ?? ''), PAD]).subarray(0, 32);
	const owner = rc4(md5(pad).subarray(0, 5), pad);
	const key = md5(pad, owner, Buffer.from([0xfc, 0xff, 0xff, 0xff]), id).subarray(0, 5);
	const own = (n: number) => md5(key, Buffer.from([n & 255, n >> 8, 0, 0, 0])).subarray(0, 10);

	const kids = pages.map((_, i) => `${4 + 2 * i} 0 R`).join(' ');
	const objects = [
		`<< /Type /Catalog /Pages 2 0 R ${password ? '' : '/OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >> '}>>`,
		`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
		'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
		...pages.flatMap(({ lines, size = [612, 792], links = [] }, i) => {
			const plain = `BT /F1 12 Tf 14 TL 40 ${size[1] - 92} Td ${lines.map((l) => `(${l}) Tj T*`).join(' ')} ET`;
			const n = 5 + 2 * i;
			const body = password ? rc4(own(n), Buffer.from(plain)).toString('latin1') : plain;
			return [
				`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${size.join(' ')}] /Contents ${n} 0 R /Resources << /Font << /F1 3 0 R >> >> /Annots [${links.join(' ')}] >>`,
				`<< /Length ${body.length} >>\nstream\n${body}\nendstream`,
			];
		}),
	];
	let out = '%PDF-1.4\n';
	const from = objects.map((o, i) => {
		const start = out.length;
		out += `${i + 1} 0 obj\n${o}\nendobj\n`;
		return `${String(start).padStart(10, '0')} 00000 n \n`;
	});
	const xref = out.length;
	const lock = `/ID [<${id.toString('hex')}> <${id.toString('hex')}>] /Encrypt << /Filter /Standard /V 1 /R 2 /P -4 /O <${owner.toString('hex')}> /U <${rc4(key, PAD).toString('hex')}> >>`;
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${from.join('')}`;
	out += `trailer << /Size ${objects.length + 1} /Root 1 0 R ${password ? lock : ''} >>\nstartxref\n${xref}\n%%EOF`;
	return Buffer.from(out, 'latin1');
}
const pdf = (text: string) => pdfOf([{ lines: [text] }]);

test('finding in a PDF marks its text, and the text stays text', async ({ page }) => {
	const text = "needle <img src=https://e.example/a onerror='window.__ran_pdf=1'> needle";
	const asked = await open(page, 'report.pdf', pdf(text), 'application/pdf');
	const layer = page.locator('.textLayer');
	await expect(layer).toContainText('needle', { timeout: 30_000 });
	await page.getByLabel('Find in this file').fill('needle');
	await expect(layer.locator('mark')).toHaveCount(2);
	await expect(layer).toContainText('<img src=');
	await expect(layer.locator('img')).toHaveCount(0);
	await quiet(page, asked);
});

test('a long PDF is one scroll, drawn where it is read, and searched to its end', async ({ page }, info) => {
	const pages = Array.from({ length: 300 }, (_, i) => ({
		lines: [`Statement ${i + 1}`, i % 100 === 41 ? 'Port Har-' : 'Accra', 'court'],
		// Some lie on their side.
		size: (i % 7 === 3 ? [792, 612] : [612, 792]) as [number, number],
	}));
	await open(page, 'long.pdf', pdfOf(pages), 'application/pdf');
	const at = page.getByLabel('Page number');
	const box = page.getByRole('document', { name: 'Pages' });
	const text = (n: number) => box.locator(`[data-page="${n}"] .textLayer`);
	await expect(text(1)).toContainText('Statement 1', { timeout: 30_000 });
	await expect(page.getByText('of 300')).toBeVisible();
	const drawn = () => box.locator('canvas').count();
	expect(await drawn()).toBeLessThan(5);

	await at.fill('150');
	await at.press('Enter');
	await expect(text(150)).toContainText('Statement 150');
	await expect(at).toHaveValue('150');
	expect(await drawn()).toBeLessThan(6);
	// Another size is another look at the same place.
	await page.getByRole('button', { name: 'Larger' }).click();
	await expect(at).toHaveValue('150');
	await expect(box.locator('[data-page="150"]')).toBeInViewport();
	await box.press('0');
	await box.press('ArrowRight');
	await expect(at).toHaveValue('151');

	await box.press('Control+f');
	await page.keyboard.type('port harcourt');
	const bar = page.getByLabel('Find in this file').locator('..');
	// From where one is: the third of three.
	await expect(bar).toContainText('3 of 3', { timeout: 20_000 });
	await expect(at).toHaveValue('242');
	const now = box.locator('mark[data-now]');
	await expect(now.first()).toBeInViewport();
	await expect(now).toHaveText(['Port Har', 'court']);
	await shot(page, info, 'pdf-find');
	await page.keyboard.press('Enter');
	await expect(bar).toContainText('1 of 3');
	await expect(at).toHaveValue('42');
	await page.keyboard.press('Shift+Enter');
	await expect(at).toHaveValue('242');
	await page.keyboard.press('Control+a');
	await page.keyboard.type('nowhere');
	await expect(bar).toContainText('Not found', { timeout: 20_000 });
	await page.keyboard.press('Escape');
	await expect(bar).not.toContainText('Not found');
	await expect(box.locator('mark')).toHaveCount(0);
});

test('a locked PDF asks for its password in its place, and keeps it nowhere', async ({ page }, info) => {
	const logs: string[] = [];
	page.on('console', (m) => logs.push(m.text()));
	const file = pdfOf([{ lines: ['Secret split'] }], 'Yaba-1');
	await open(page, 'locked.pdf', file, 'application/pdf');
	const word = page.getByLabel('Password');
	await expect(word).toBeFocused({ timeout: 30_000 });
	await word.fill('wrong-word');
	await word.press('Enter');
	await expect(page.getByText('That isn’t its password.')).toBeVisible();
	await expect(word).toHaveValue('');
	await shot(page, info, 'pdf-password');
	await word.fill('Yaba-1');
	await page.getByRole('button', { name: 'Open', exact: true }).click();
	await expect(page.locator('.textLayer')).toContainText('Secret split', { timeout: 30_000 });
	await expect(word).toHaveCount(0);
	const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.body.innerHTML]));
	const told = JSON.stringify(await invokedCommands(page)) + logs.join() + kept;
	expect(told).not.toContain('Yaba-1');
	expect(told).not.toContain('wrong-word');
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

	test(`a link to another computer says where it leads (${mode})`, async ({ page }, info) => {
		await theme(page, mode);
		const said =
			'This is a link to another computer (`\\\\nas\\work`). Ikenga doesn’t follow it. To work there, add that folder as a project.';
		const host = { fs_read: { __error: said }, fs_stat: { __error: said } };
		await open(page, 'work', Buffer.from(''), 'application/octet-stream', host);
		const plate = page.getByRole('region', { name: 'work' });
		await expect(plate).toContainText('This is a link to another computer');
		await expect(plate).toContainText('It leads to \\\\nas\\work.');
		await shot(page, info, `viewer-link-away-${mode}`);
		await expect(plate.getByRole('button', { name: 'Try again' })).toHaveCount(0);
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
	await expect(doc).toContainText('Shown as text: it has comments, or a comma after the last one.');
	await expect(doc).toContainText('// for the tests');
	await open(page, 'broken.json', Buffer.from('{\n  "a": 1\n  "b": 2\n}\n'), 'application/json');
	await expect(doc).toContainText('Shown as text: line 2 needs a comma at its end.');
	await doc.getByRole('button', { name: 'Go to line 2' }).click();
	await expect(doc.locator('[data-line="2"]')).toBeVisible();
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
	XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Name'], ...rows('May', 2500)]), 'May');
	XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Name'], ...rows('June', 3)]), 'June');
	const bytes = Buffer.from(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
	const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
	await open(page, 'splits.xlsx', bytes, mime);
	const main = page.getByRole('main');
	await expect(main.getByText('2,500 rows, 1 column')).toBeVisible();
	await main.getByRole('grid', { name: 'May' }).press('Control+End');
	await expect(main.getByRole('gridcell', { name: 'May 2499' })).toBeInViewport();
	await main.getByRole('button', { name: 'June' }).click();
	await expect(main.getByRole('gridcell', { name: 'June 2' })).toBeVisible();
	await expect(main.getByRole('gridcell', { name: /May/ })).toHaveCount(0);
});

test('a table is sorted, filtered, looked through by keyboard and copied', async ({ page }, info) => {
	const copied = () =>
		page.evaluate(() => {
			const all = (window as any).__IKENGA_E2E__.calls as { cmd: string; args: any }[];
			return all.filter((c) => c.cmd.includes('clipboard')).at(-1)?.args;
		});
	const n = 60_000;
	const line = (i: number) => `Release ${i % 40};"Okoro, A.";${((((i * 7919) % n) + 1) * 10 + 0.5).toLocaleString('de-DE')};;x;y`;
	const text = `Release;Payee;Share;Note\r\n${Array.from({ length: n }, (_, i) => line(i)).join('\r\n')}\r\nMünze;"two\nlines";;;;`;
	await open(page, 'royalties.csv', Buffer.from(text, 'latin1'), 'text/csv');
	const grid = page.getByRole('grid');
	const cell = (row: number, col: number) =>
		grid.locator(`[aria-rowindex="${row + 1}"] [role=gridcell][aria-colindex="${col + 1}"]`);
	// All six columns, though the heading names four.
	await expect(page.getByText('60,001 rows, 6 columns')).toBeVisible();
	await expect(cell(1, 6)).toHaveText('y');
	expect(await grid.getByRole('row').count()).toBeLessThan(80);

	const share = grid.getByRole('columnheader', { name: 'Share' });
	await share.getByRole('button').click();
	await expect(share).toHaveAttribute('aria-sort', 'ascending');
	await expect(cell(1, 3)).toHaveText('10,5');
	await share.getByRole('button').click();
	await expect(cell(1, 3)).toHaveText('600.000,5');
	// The one with nothing in it is last this way round too.
	await grid.press('Control+End');
	await expect(cell(60_001, 1)).toHaveText('Münze');
	await grid.press('Home');
	await grid.press('ArrowRight');
	await expect(page.locator('[data-state="whole-cell"]')).toHaveText('two\nlines');
	await expect(cell(60_001, 2)).toBeInViewport({ ratio: 1 });
	await grid.press('Control+c');
	await expect.poll(copied).toMatchObject({ text: 'two\nlines' });
	await shot(page, info, 'table');
	await page.getByRole('button', { name: 'Back to the file’s order' }).click();
	await expect(cell(1, 1)).toHaveText('Release 0');

	await grid.press('Control+f');
	await page.keyboard.type('münze');
	await expect(page.getByText('1 of 60,001 rows')).toBeVisible();
	await expect(cell(1, 1)).toHaveText('Münze');
	await page.keyboard.type('x');
	await expect(page.getByText('No row has “münzex”.')).toBeVisible();
	await page.getByRole('button', { name: 'Clear the filter' }).click();
	await expect(cell(1, 1)).toHaveText('Release 0');

	await cell(1, 1).click();
	await cell(2, 2).click({ modifiers: ['Shift'] });
	await grid.press('Control+c');
	const both = 'Release 0\tOkoro, A.\nRelease 1\tOkoro, A.';
	await expect.poll(copied).toMatchObject({ text: both });
});

test('a day is not cut off in its column', async ({ page }) => {
	const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
	await open(page, 'real.xlsx', readFileSync('src/viewer/table/fixtures/real.xlsx'), mime);
	for (const day of ['2025-12-24', '2025-12-24 18:30', '2024-02-29 00:00', '-1,234.50']) {
		const cell = page.getByRole('gridcell', { name: day, exact: true });
		await expect(cell).toBeVisible();
		expect(await cell.evaluate((e) => e.scrollWidth <= e.clientWidth), day).toBe(true);
	}
	await expect(page.getByRole('gridcell', { name: '=D2*2' })).toBeVisible();
});

test('a table taller than a page can be is reached to its last row', async ({ page }) => {
	const n = 900_000;
	await open(page, 'long.csv', Buffer.from(`N\n${Array.from({ length: n }, (_, i) => i).join('\n')}`), 'text/csv');
	const grid = page.getByRole('grid');
	await expect(page.getByText('900,000 rows, 1 column')).toBeVisible();
	const cell = (v: number) => grid.getByRole('gridcell', { name: String(v), exact: true });
	await grid.press('Control+End');
	await expect(cell(n - 1)).toBeInViewport({ ratio: 1 });
	for (let i = 0; i < 40; i++) await grid.press('ArrowUp');
	await expect(cell(n - 41)).toBeInViewport({ ratio: 1 });
	await grid.evaluate((el) => {
		el.scrollTop = el.scrollHeight / 2;
	});
	// Row after row, none left out.
	await expect
		.poll(async () => {
			const there = (await grid.getByRole('gridcell').allTextContents()).map(Number);
			const middle = Math.abs(there[0] - n / 2) < 1000;
			return middle && there.every((v, i) => v === there[0] + i);
		})
		.toBe(true);
});

test('a copy while another order is made takes nothing, and says so', async ({ page }) => {
	const long = 'x'.repeat(1_000_000);
	await open(page, 'a.csv', Buffer.from(`Name,Share\nB,2\nA,1\n${long},3\n`), 'text/csv');
	const grid = page.getByRole('grid');
	await grid.getByRole('gridcell', { name: 'B', exact: true }).click();
	// Both before the next order can be there.
	await grid.evaluate((el) => {
		(el as HTMLElement).focus();
		el.querySelector<HTMLElement>('[role=columnheader] button')?.click();
		el.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }));
	});
	await expect(page.getByText('The table has changed. Nothing was copied.')).toBeVisible();
	const calls = await invokedCommands(page);
	expect(calls.filter((c) => c.cmd.includes('clipboard'))).toEqual([]);
	// A cell with a megabyte in it: the start in its place, all of it underneath.
	const huge = grid.getByRole('gridcell', { name: /^xxx/ });
	expect((await huge.textContent())?.length).toBe(300);
	await huge.click();
	const all = page.locator('[data-state="whole-cell"]');
	expect((await all.textContent())?.length).toBe(long.length);
});

test('a number that could be two is said, and turned round with a word', async ({ page }, info) => {
	await theme(page, 'light');
	await page.setViewportSize({ width: 760, height: 620 });
	await open(page, 'a.csv', Buffer.from('Name,Share\nA,1.234\nB,900\nC,2\n'), 'text/csv');
	const names = page.getByRole('grid').locator('[role=gridcell][aria-colindex="2"]');
	await page.getByRole('columnheader', { name: 'Share' }).getByRole('button').click();
	await expect(names).toHaveText(['A', 'C', 'B']);
	await expect(page.getByText('“1.234” could be 1 point 234 or 1234. Sorted as 1 point 234.')).toBeVisible();
	await shot(page, info, 'table-doubt');
	await page.getByRole('button', { name: 'Sort as 1234' }).click();
	await expect(names).toHaveText(['C', 'B', 'A']);
	await expect(page.getByRole('button', { name: 'Sort as 1 point 234' })).toBeVisible();
});

test('a list of a hundred thousand is drawn in parts', async ({ page }) => {
	const list = JSON.stringify(Array.from({ length: 100_000 }, (_, i) => ({ i })));
	await open(page, 'list.json', Buffer.from(list), 'application/json');
	const more = page.getByRole('button', { name: 'Show 500 more of 100,000' });
	await expect(more).toBeVisible();
	await more.press('Enter');
	await expect(page.getByRole('button', { name: '"999"' })).toBeAttached();
});

/** A page with a JPEG 2000 picture, and Chinese text that brings no font. */
function scan(picture: Buffer): Buffer {
	const body =
		'BT /F2 24 Tf 40 300 Td <4E2D6587> Tj ET BT /F1 24 Tf 40 200 Td (plain text) Tj ET q 500 0 0 250 40 400 cm /I Do Q';
	const objects: (string | Buffer)[] = [
		'<< /Type /Catalog /Pages 2 0 R >>',
		'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
		'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /I 5 0 R >> /Font << /F1 6 0 R /F2 7 0 R >> >> >>',
		`<< /Length ${body.length} >>\nstream\n${body}\nendstream`,
		Buffer.concat([
			Buffer.from(
				`<< /Type /XObject /Subtype /Image /Width 40 /Height 20 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /JPXDecode /Length ${picture.length} >>\nstream\n`
			),
			picture,
			Buffer.from('\nendstream'),
		]),
		'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
		'<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [8 0 R] >>',
		'<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /FontDescriptor 9 0 R >>',
		'<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 93 >>',
	];
	let out = Buffer.from('%PDF-1.5\n');
	let from = '';
	objects.forEach((o, i) => {
		from += `${String(out.length).padStart(10, '0')} 00000 n \n`;
		out = Buffer.concat([out, Buffer.from(`${i + 1} 0 obj\n`), Buffer.from(o), Buffer.from('\nendobj\n')]);
	});
	const end = `xref\n0 10\n0000000000 65535 f \n${from}trailer << /Size 10 /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF`;
	return Buffer.concat([out, Buffer.from(end)]);
}
/** 40 by 20, all red. */
const JP2 = Buffer.from('AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAAAtanAyaAAAABZpaGRyAAAAFAAAACgAAwcHAAAAAAAPY29scgEAAAAAABAAAACyanAyY/9P/1EALwAAAAAAKAAAABQAAAAAAAAAAAAAACgAAAAUAAAAAAAAAAAAAwcBAQcBAQcBAf9SAAwAAAABAAQEBAAB/1wAEEBASEhQSEhQSEhQSEhQ/2QAJQABQ3JlYXRlZCBieSBPcGVuSlBFRyB2ZXJzaW9uIDIuNS40/5AACgAAAAAALgAB/5PPtBQB2E5bgd+AGAiOD9+AGAiOD4CAgICAgICAgICAgP/Z', 'base64');

test('a scan in JPEG 2000 shows; what can’t be shown is said', async ({ page }) => {
	const mime = 'application/pdf';
	await open(page, 'scan.pdf', scan(JP2), mime);
	const canvas = page.locator('[data-page="1"] canvas');
	const middle = () =>
		canvas.evaluate((c: HTMLCanvasElement) => {
			const at = [c.width * 0.4, c.height * 0.33] as const;
			return [...(c.getContext('2d')?.getImageData(...at, 1, 1).data ?? [])].slice(0, 3);
		});
	await expect.poll(middle, { timeout: 30_000 }).toEqual([254, 0, 0]);
	const lost = page.getByText('A picture on this page can’t be shown.');
	await expect(lost).toHaveCount(0);
	await expect(page.getByText('Some characters may be wrong.')).toBeVisible();

	const broken = Buffer.from(JP2);
	broken.fill(0, 90);
	await open(page, 'broken.pdf', scan(broken), mime);
	await expect(lost).toBeVisible({ timeout: 30_000 });
	await open(page, 'plain.pdf', pdf('plain'), mime);
	await expect(page.locator('.textLayer')).toContainText('plain', { timeout: 30_000 });
	await expect(lost).toHaveCount(0);
	await expect(page.getByText('Some characters may be wrong.')).toHaveCount(0);
});

test('JSON that isn’t right is not saved, and says which line needs what', async ({ page }, info) => {
	const file = '{\n  "name": "royalti-co",\n  "id": 12345678901234567890\n}\n';
	await open(page, 'package.json', Buffer.from(file), 'application/json');
	const main = page.getByRole('main');
	// Every digit of it, though a browser's numbers have fewer.
	await expect(main.getByText('12345678901234567890')).toBeVisible();
	await main.getByRole('button', { name: 'Edit', exact: true }).click();
	const editor = page.locator('.cm-content');
	await editor.click();
	await page.keyboard.press('Control+a');
	await page.keyboard.insertText('{\n  "name": "royalti-co"\n  "private": true\n}\n');
	await page.keyboard.press('Control+s');
	const banner = main.getByRole('alert').filter({ hasText: 'Not saved' });
	await expect(banner).toContainText('Not saved: line 2 needs a comma at its end');
	await expect(banner).toContainText('This file has to be valid JSON.');
	await shot(page, info, 'json-not-saved');
	await banner.getByRole('button', { name: 'Go to line 2' }).click();
	await page.keyboard.press('End');
	await page.keyboard.type(',');
	await page.keyboard.press('Control+s');
	await expect(banner).toHaveCount(0);
	const written = async () => (await invokedCommands(page)).filter((c) => c.cmd.startsWith('fs_write'));
	await expect.poll(written).toHaveLength(1);
	const { bytes } = (await written())[0].args as { bytes: number[] };
	expect(JSON.parse(Buffer.from(bytes).toString())).toEqual({ name: 'royalti-co', private: true });
});

/** Black, with a white dot at `dot`. */
function png(w: number, h: number, dot: [number, number]): Buffer {
	const raw = Buffer.alloc((w * 3 + 1) * h);
	for (let y = -2; y <= 2; y++) {
		for (let x = -2; x <= 2; x++) raw.fill(255, (dot[1] + y) * (w * 3 + 1) + 1 + (dot[0] + x) * 3, (dot[1] + y) * (w * 3 + 1) + 4 + (dot[0] + x) * 3);
	}
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type), data]);
		const out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(crc32(body), body.length + 4);
		return out;
	};
	const head = Buffer.alloc(13);
	head.writeUInt32BE(w, 0);
	head.writeUInt32BE(h, 4);
	head.set([8, 2, 0, 0, 0], 8);
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk('IHDR', head),
		chunk('IDAT', deflateSync(raw)),
		chunk('IEND', Buffer.alloc(0)),
	]);
}

test('a picture fits, grows at the pointer, and is moved to its edges', async ({ page }, info) => {
	const bytes = png(3000, 2000, [2990, 1990]);
	await open(page, 'chart.png', bytes, 'image/png');
	const box = page.getByRole('region', { name: 'Picture' });
	const img = box.getByRole('img', { name: 'chart.png' });
	const main = page.getByRole('main');
	await expect(main.getByText(/^PNG, 3000 × 2000, \d/)).toBeVisible();
	const room = async () => {
		const [b, i] = [await box.boundingBox(), await img.boundingBox()];
		if (!b || !i) throw new Error('not there');
		return { left: i.x - b.x, top: i.y - b.y, right: b.x + b.width - i.x - i.width, bottom: b.y + b.height - i.y - i.height, w: i.width, b };
	};
	// All of it, in the middle.
	const all = await room();
	for (const side of [all.left, all.top, all.right, all.bottom]) expect(side).toBeGreaterThan(20);
	expect(Math.abs(all.left - all.right)).toBeLessThan(2);
	await shot(page, info, 'picture');

	await box.press('1');
	await expect(main.getByText('100%')).toBeVisible();
	expect((await room()).w).toBeCloseTo(3000, 0);
	// To its last corner, and no further.
	await box.evaluate((el) => el.scrollTo(1e6, 1e6));
	const end = await room();
	for (const side of [end.right, end.bottom]) {
		expect(side).toBeGreaterThanOrEqual(0);
		expect(side).toBeLessThan(60);
	}
	const { x, y } = all.b;
	await page.mouse.move(x + 200, y + 200);
	await page.mouse.down();
	await page.mouse.move(x + 260, y + 230, { steps: 4 });
	await page.mouse.up();
	const moved = await room();
	expect(moved.left - end.left).toBeCloseTo(60, 0);
	expect(moved.top - end.top).toBeCloseTo(30, 0);

	// The spot under the pointer stays under it.
	const under = async () => {
		const i = await img.boundingBox();
		return i ? (x + 200 - i.x) / i.width : 0;
	};
	const before = await under();
	await page.mouse.move(x + 200, y + 200);
	await page.keyboard.down('Control');
	await page.mouse.wheel(0, -120);
	await page.keyboard.up('Control');
	await expect(main.getByText('150%')).toBeVisible();
	expect(await under()).toBeCloseTo(before, 2);
	await main.getByRole('button', { name: 'Show all of it' }).click();
	expect((await room()).w).toBeCloseTo(all.w, 0);
});

test('a jump inside a Word document goes there, and Ikenga stays where it is', async ({ page }) => {
	const pkg = 'http://schemas.openxmlformats.org/package/2006';
	const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
	const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
	const p = (t: string) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
	const doc = zip({
		'[Content_Types].xml': `<Types xmlns="${pkg}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
		'_rels/.rels': `<Relationships xmlns="${pkg}/relationships"><Relationship Id="r" Type="${rel}/officeDocument" Target="word/document.xml"/></Relationships>`,
		'word/document.xml': `<w:document xmlns:w="${word}"><w:body><w:p><w:hyperlink w:anchor="terms"><w:r><w:t>To the terms</w:t></w:r></w:hyperlink></w:p>${p('filler').repeat(80)}<w:p><w:bookmarkStart w:id="1" w:name="terms"/><w:r><w:t>The terms</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>${p('filler').repeat(80)}</w:body></w:document>`,
	});
	await open(page, 'a.docx', doc, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
	const here = page.url();
	const link = page.getByRole('link', { name: 'To the terms' });
	await expect(link).toBeVisible({ timeout: 30_000 });
	const terms = page.getByText('The terms', { exact: true });
	await expect(terms).not.toBeInViewport();
	await link.press('Enter');
	await expect(terms).toBeInViewport();
	await page.locator('[data-state="docx-ready"]').evaluate((el) => el.scrollTo(0, 0));
	await link.click({ button: 'middle' });
	await expect(terms).not.toBeInViewport();
	await link.click();
	await expect(terms).toBeInViewport();
	expect(page.url()).toBe(here);
	expect(page.context().pages()).toHaveLength(1);
});
