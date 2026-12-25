// Links in a PDF: they say where they lead, and open in the browser.

import { expect, type Page, test } from '@playwright/test';
import {
	installTauriMock,
	invokedCommands,
	MOCK_SEAT_PROJECT,
	seatResponses,
	seatTerminalResponses,
} from './fixtures/tauri-mock';

/** Three pages; on the first a link at each height. */
function pdf(links: Record<number, string>): Buffer {
	const annots = Object.entries(links).map(
		([y, action]) =>
			`<< /Type /Annot /Subtype /Link /Rect [40 ${y} 300 ${Number(y) + 30}] ${action} >>`
	);
	const page = (more = '') => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ${more} >>`;
	const objects = [
		'<< /Type /Catalog /Pages 2 0 R >>',
		'<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>',
		page(`/Annots [${annots.join(' ')}]`),
		page(),
		page(),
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
const uri = (u: string) => `/A << /S /URI /URI (${u}) >>`;

async function open(page: Page, links: Record<number, string>) {
	const bytes = pdf(links);
	const mime = 'application/pdf';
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
		},
	});
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	const bar = page.getByRole('textbox', { name: 'Address' });
	await expect(bar).toBeVisible({ timeout: 60_000 });
	await bar.fill(`${MOCK_SEAT_PROJECT.root_path}/links.pdf`);
	await bar.press('Enter');
	const sheet = page.locator('.react-pdf__Page').first();
	await expect(page.locator('.annotationLayer section').first()).toBeAttached({ timeout: 30_000 });

	// From here on, every time the window itself would go somewhere, or open another.
	const gone: string[] = [];
	page.on('request', (r) => {
		if (r.isNavigationRequest() && r.frame() === page.mainFrame()) gone.push(r.url());
	});
	page.context().on('page', (p) => gone.push(`window ${p.url()}`));
	const click = async (y: number, how: Parameters<Page['mouse']['click']>[2] = {}) => {
		const b = await sheet.boundingBox();
		if (!b) throw new Error('no page');
		const scale = b.width / 612;
		await page.mouse.click(b.x + 100 * scale, b.y + (792 - y - 15) * scale, how);
	};
	const opened = async () =>
		(await invokedCommands(page)).filter((c) => c.cmd === 'plugin:shell|open').map((c) => c.args);
	return { gone, click, opened, ask: page.getByRole('region', { name: 'Link in this file' }) };
}

test('a web link says where it leads, and opens in the browser', async ({ page }) => {
	const { gone, click, opened, ask } = await open(page, {
		600: uri('https://e.example/a?b=c'),
		560: uri('mailto:a@e.example'),
	});
	await click(600);
	await expect(ask).toContainText('This link goes to e.example');
	await expect(ask).toContainText('https://e.example/a?b=c');
	await page.keyboard.press('Escape');
	await expect(ask).toHaveCount(0);
	expect(await opened()).toEqual([]);
	// The focus is back on it.
	await page.keyboard.press('Enter');
	await ask.getByRole('button', { name: 'Open in your browser' }).click();
	await expect.poll(opened).toMatchObject([{ path: 'https://e.example/a?b=c' }]);
	await click(560);
	await expect(ask).toContainText('This link writes an e-mail to a@e.example');
	await ask.getByRole('button', { name: 'Not now' }).click();
	expect(gone).toEqual([]);
	expect(await opened()).toHaveLength(1);
});

test('other links, and other ways of clicking, do nothing', async ({ page }) => {
	const { gone, click, opened, ask } = await open(page, {
		600: uri('https://e.example/a'),
		560: uri('http://localhost:9/'),
		520: uri('ftp://e.example/f'),
		480: uri('javascript:window.__ran=1'),
		440: uri('relative/page.html'),
		400: '/A << /S /Launch /F (calc.exe) >>',
		360: '/A << /S /JavaScript /JS (window.__ran=1; app.launchURL\\("https://e.example/js"\\)) >>',
		320: '/A << /S /SubmitForm /F << /FS /URL /F (https://e.example/send) >> >>',
	});
	for (const y of [600, 560, 520, 480, 440, 400, 360, 320]) {
		await click(y, { button: 'middle' });
		await page.keyboard.down('Control');
		await click(y);
		await page.keyboard.up('Control');
		await page.keyboard.down('Shift');
		await click(y);
		await page.keyboard.up('Shift');
	}
	await click(600);
	await expect(ask).toContainText('e.example');
	await page.waitForTimeout(500);
	expect(gone).toEqual([]);
	expect(await opened()).toEqual([]);
	expect(await page.evaluate(() => '__ran' in window)).toBe(false);
	// None of them has an address the browser could go to by itself.
	const hrefs = page.locator('.annotationLayer a[href]:not([href^="#"]):not([href=""])');
	await expect(hrefs).toHaveCount(0);
});

test('a link inside the document goes to its page', async ({ page }) => {
	const { gone, click } = await open(page, { 600: '/Dest [5 0 R /XYZ 0 700 0]' });
	await click(600);
	await expect(page.getByLabel('Page number')).toHaveValue('3');
	expect(gone).toEqual([]);
});
