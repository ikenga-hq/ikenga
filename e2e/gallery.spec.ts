// The artifact gallery, and the same list on Home, in the sidebar and in search.

import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import {
	artifactScan,
	installTauriMock,
	MOCK_SEAT_PROJECT,
	type MockResponses,
	seatResponses,
	seatTerminalResponses,
} from './fixtures/tauri-mock';

const NOW = Date.now();
const MIN = 60_000;
const ROOT = MOCK_SEAT_PROJECT.root_path;
const page_ = (file: string, kind: string | null, minutesAgo: number, more: object = {}) => ({
	path: `${ROOT}/${file}.html`,
	name: file.split('/').pop(),
	kind,
	version: null,
	starred: false,
	has_manifest: kind !== null,
	modified_at: NOW - minutesAgo * MIN,
	size_bytes: 48_000,
	...more,
});
const DAY = 24 * 60;
const ROWS = [
	page_('dashboards/pulse/royalti-pulse', 'dashboard', 0, { starred: true }),
	page_('dashboards/pulse/royalti-pulse-v3', 'dashboard', 80),
	page_('dashboards/pulse/royalti-pulse-v2', 'dashboard', DAY),
	page_('one-pagers/payout-explainer', 'one-pager', 1),
	page_('one-pagers/q3-splits-review-for-harmattan-records-with-comments', 'one-pager', 60),
	page_('dashboards/release-tracker', 'dashboard', 120),
	page_('dashboards/missing-splits-by-label', 'dashboard', DAY * 1.2),
	page_('sites/launch-page', 'site', DAY * 1.3),
	page_('slides/board-update-q3', 'slides', DAY * 18),
	page_('old-catalogue', null, DAY * 24),
];
const PICTURE = `<!doctype html><meta charset="utf-8"><style>body{margin:0;padding:64px;font:20px system-ui;background:#f6f4f0;color:#2a2016}b{font-size:44px}p{display:flex;gap:120px}</style><h1>Splits needing review</h1><p><span><b>14</b><br>Rounding</span><span><b>9</b><br>Missing</span><span><b>4</b><br>Conflict</span></p>`;
const BASE: MockResponses = {
	chi_list: [],
	...seatResponses(),
	...seatTerminalResponses(),
	project_artifacts_scan: artifactScan(ROWS),
	comment_list: {
		__byArg: {
			key: 'artifactPath',
			values: { [`${ROOT}/dashboards/pulse/royalti-pulse-v3.html`]: [{ id: 1, status: 'open' }] },
			fallback: [],
		},
	},
	fs_read: { bytes: [...Buffer.from(PICTURE)], mime: 'text/html' },
	viewer_port: 47_821,
	viewer_serve: { token: 't', url: '/__viewer/t/' },
};

async function boot(
	page: Page,
	to: string,
	{ mode = 'dark', responses = {} }: { mode?: 'dark' | 'light'; responses?: MockResponses } = {}
) {
	await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
	await page.addInitScript((m) => {
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({ state: { theme: 'A', mode: m, density: 'comfortable' }, version: 2 })
		);
		localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi', 'obi']));
	}, mode);
	await installTauriMock(page, { responses: { ...BASE, ...responses } });
	await page.route('http://localhost:47821/**', (route) =>
		route.fulfill({ contentType: 'text/html', body: PICTURE })
	);
	await page.goto(to, { waitUntil: 'domcontentloaded' });
	await expect(page.getByTestId('needs-you-button')).toBeVisible({ timeout: 60_000 });
}
const gallery = (page: Page) => page.getByTestId('gallery');
const panel = (page: Page) => page.getByRole('complementary', { name: 'Details' });

/** Nothing sticks out sideways and no words are under 12 px, the preview aside. */
async function fitsAndReads(page: Page) {
	await expect
		.poll(() =>
			gallery(page).evaluate((el) => {
				const limit = el.getBoundingClientRect().right + 1;
				const all = [...el.querySelectorAll('*')].filter(
					(c) => c.getClientRects().length > 0 && !c.closest('[data-preview]')
				);
				return {
					beyond: all
						.filter((c) => c.getBoundingClientRect().right > limit)
						.map((c) => c.outerHTML.slice(0, 100)),
					small: all
						.filter((c) => [...c.childNodes].some((n) => n.nodeType === 3 && n.textContent?.trim()))
						.filter((c) => Number.parseFloat(getComputedStyle(c).fontSize) < 12)
						.map((c) => c.outerHTML.slice(0, 100)),
				};
			})
		)
		.toEqual({ beyond: [], small: [] });
}

test('one row per artifact, filtered by kind, with its versions beside it', async ({ page }) => {
	await boot(page, '/artifacts/home');
	await expect(gallery(page).locator('[data-row]')).toHaveCount(8);
	await gallery(page).getByRole('button', { name: 'Dashboard 3' }).click();
	await expect(gallery(page).locator('[data-row]')).toHaveCount(3);
	await gallery(page).getByText('royalti-pulse', { exact: true }).click();
	await expect(panel(page)).toContainText('1 open comment');
	// The preview is a picture: sandboxed, and out of the keyboard's way.
	const frame = panel(page).locator('[data-preview] iframe');
	await expect(frame).toHaveAttribute('sandbox', /allow-scripts/);
	expect(await frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
	await expect(panel(page).locator('[data-preview]')).toHaveAttribute('inert', '');
	await panel(page).getByRole('button', { name: 'Compare' }).click();
	await expect(gallery(page)).toBeHidden();
	await expect(page.getByRole('tab', { name: /royalti-pulse/ }).first()).toBeVisible();
});

test('starring works from the row and stays', async ({ page }) => {
	await boot(page, '/artifacts/home');
	const star = gallery(page)
		.locator('[data-row]', { hasText: 'payout-explainer' })
		.getByRole('button', { name: /^Star/ });
	await star.click();
	await expect(star).toHaveAttribute('aria-pressed', 'true');
	await gallery(page).getByRole('button', { name: 'Starred', exact: true }).click();
	await expect(gallery(page).locator('[data-row]')).toHaveCount(2);
});

test('an old link to one kind opens the gallery on it', async ({ page }) => {
	await boot(page, '/artifacts/by-kind/slides');
	await expect(gallery(page).getByRole('button', { name: 'Slides 1' })).toHaveAttribute(
		'aria-pressed',
		'true'
	);
});

test('a list with gaps says so on the page, on Home, in the sidebar and in search', async ({
	page,
}) => {
	await boot(page, '/', {
		responses: {
			project_artifacts_scan: artifactScan(ROWS, { stopped_early: true, looked_at: 20_000 }),
		},
	});
	const words = 'Some artifacts may be missing';
	await expect(page.locator('[data-home-section="came-out"]')).toContainText(words);
	await expect(page.getByTestId('explorer-section-error').first()).toContainText(words);
	await page.keyboard.press('Control+k');
	await page.keyboard.type('pulse');
	await expect(page.getByRole('dialog')).toContainText(words);
	await page.keyboard.press('Escape');
	await page
		.locator('[data-home-section="came-out"]')
		.getByRole('button', { name: 'See all' })
		.click();
	await expect(gallery(page)).toContainText(words);
});

test('a project folder that is gone is never "nothing built"', async ({ page }) => {
	await boot(page, '/artifacts/home', {
		responses: { project_artifacts_scan: artifactScan([], { root: 'missing' }) },
	});
	await expect(gallery(page)).toContainText('Couldn’t read this project’s artifacts');
	await expect(page.getByText('Nothing built yet')).toHaveCount(0);
});

for (const mode of ['dark', 'light'] as const) {
	test(`pictures (${mode})`, async ({ page }, info) => {
		const shot = (name: string) =>
			page.screenshot({
				path: process.env.GALLERY_SCREENSHOT_DIR
					? path.join(process.env.GALLERY_SCREENSHOT_DIR, name)
					: info.outputPath(name),
			});
		await boot(page, '/artifacts/home', { mode });
		await gallery(page).getByText('royalti-pulse', { exact: true }).click();
		await expect(panel(page)).toContainText('1 open comment');
		await expect(
			panel(page).frameLocator('[data-preview] iframe').getByText('Splits needing review')
		).toBeVisible();
		await fitsAndReads(page);
		await shot(`gallery-${mode}.png`);
		await page.setViewportSize({ width: 1024, height: 700 });
		await fitsAndReads(page);
		await shot(`gallery-detail-narrow-${mode}.png`);
		await page.setViewportSize({ width: 860, height: 700 });
		await fitsAndReads(page);
		await panel(page).getByRole('button', { name: 'Back to the list' }).click();
		await fitsAndReads(page);
		await shot(`gallery-narrow-${mode}.png`);
	});
}
