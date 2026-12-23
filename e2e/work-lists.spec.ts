// To-dos, scratchpads, automations and the Outbox page, end to end against the
// mocked host and a small bridge that keeps the real one's rule: a write names
// what it was made from, and is refused when that is no longer stored.

import path from 'node:path';
import { expect, type Page, type TestInfo, test } from '@playwright/test';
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
const HOUR = 60 * MIN;
const SCOPE = `project:${MOCK_SEAT_PROJECT.id}`;
type Row = Record<string, unknown> & { updated_at: number };
type Host = Record<string, (...args: unknown[]) => void>;

const todo = (id: string, title: string, minutesAgo: number, more: object = {}): Row => ({
	id,
	scope: SCOPE,
	title,
	body: null,
	status: 'open',
	tags: [],
	blocker_id: null,
	assignee: null,
	created_at: NOW - minutesAgo * MIN,
	updated_at: NOW - minutesAgo * MIN,
	completed_at: null,
	created_by: null,
	updated_by: null,
	...more,
});
const TODOS = () => [
	todo('migrate', 'Run the rounding migration on staging', 2, {
		status: 'blocked',
		assignee: '@lead',
	}),
	todo('note', 'Send the Q3 splits note to labels', 120, {
		assignee: '@docs',
		blocker_id: 'review',
		body: 'The note is written and in the Outbox. It quotes the rounding total from WP-64, so it can’t go out until that diff is reviewed.',
		tags: ['q3', 'labels'],
		created_by: '@docs',
	}),
	todo('resume', 'Fix codex resume on restart', 3, { status: 'in_progress', assignee: '@scout' }),
	todo('status', 'Bring STATUS.md up to date', 12, { status: 'in_progress', assignee: '@docs' }),
	todo('review', 'Review WP-64 diff', 120, { assignee: 'you', created_by: '@lead' }),
	todo('owner', 'Find who owns the 9 missing splits', 1500),
	todo('old', 'Remove the old catalogue import', 60 * 24 * 18),
	todo('d1', 'Pin the lockfile', 3000, { status: 'done', completed_at: NOW - 3000 * MIN }),
	todo('d2', 'Try the other rounding', 3000, { status: 'cancelled' }),
];
const pad = (name: string, body: string, minutesAgo: number, by: string | null = 'you'): Row => ({
	id: name,
	scope: SCOPE,
	name,
	body,
	updated_at: NOW - minutesAgo * MIN,
	updated_by: by,
});
const ROUNDING =
	'Rounding happens twice: once per track, then again on the statement total.\n\nLargest gap so far is Lagos Nights, 0.01% across 14 tracks.';
const PADS = () => [
	pad('rounding-notes', ROUNDING, 1),
	pad('label-call-21-dec', 'Ask who owns 12.5%', 26 * 60),
	pad('release-checklist', '# Artwork, ISRC, splits signed', 3 * 24 * 60, '@site'),
	pad('codex-resume', 'Resume id gets lost', 4 * 24 * 60, '@scout'),
];

/** The local bridge, kept in this process. */
class Bridge {
	todos = TODOS();
	pads = PADS();
	down = false;
	version = NOW;
	constructor(private page: Page) {}

	private changed(current: Row | null) {
		return { status: 409, body: { error: 'changed', message: 'changed', current } };
	}
	private answer(url: URL, body: Record<string, any>): { status?: number; body: unknown } {
		const scope = url.searchParams.get('scope') ?? body.scope;
		const at = (name: unknown) => this.pads.find((p) => p.scope === scope && p.name === name);
		switch (url.pathname) {
			case '/iyke/todo/list':
				return { body: { scope, todos: this.todos.filter((t) => t.scope === scope) } };
			case '/iyke/todo/create': {
				const made = todo(`new-${this.todos.length}`, body.title, 0, {
					scope,
					assignee: body.assignee || null,
					created_by: body.by,
				});
				this.todos.push(made);
				return { body: { id: made.id } };
			}
			case '/iyke/todo/update': {
				const { id, by, expect: seen, ...patch } = body;
				const now = this.todos.find((t) => t.id === id)!;
				for (const [k, v] of Object.entries(seen)) {
					if ((now[k] ?? null) !== (v || null)) return this.changed(now);
				}
				Object.assign(now, patch, { updated_by: by, updated_at: ++this.version });
				return { body: { id } };
			}
			case '/iyke/scratchpad/list':
				return {
					body: {
						scope,
						scratchpads: this.pads
							.filter((p) => p.scope === scope)
							.sort((a, b) => b.updated_at - a.updated_at)
							.map((p) => ({ ...p, preview: String(p.body).slice(0, 200) })),
					},
				};
			case '/iyke/scratchpad/read': {
				const found = at(url.searchParams.get('name'));
				return found ? { body: found } : { status: 404, body: 'not found' };
			}
			case '/iyke/scratchpad/write': {
				const now = at(body.name);
				if ((now?.updated_at ?? 0) !== body.if_updated_at) return this.changed(now ?? null);
				const next = { ...pad(body.name, body.body, 0, body.by), updated_at: ++this.version };
				if (now) Object.assign(now, next);
				else this.pads.push(next);
				return { body: { updated_at: next.updated_at } };
			}
			case '/iyke/scratchpad/delete':
				this.pads = this.pads.filter((p) => p.name !== body.name);
				return { body: { ok: true } };
		}
		return { body: {} };
	}
	async install() {
		await this.page.route('http://iyke.e2e.invalid/**', async (route) => {
			const headers = {
				'access-control-allow-origin': '*',
				'access-control-allow-headers': 'authorization, content-type',
			};
			if (route.request().method() === 'OPTIONS') return route.fulfill({ headers });
			if (this.down) return route.abort();
			const { status = 200, body } = this.answer(
				new URL(route.request().url()),
				route.request().postDataJSON() ?? {}
			);
			return route.fulfill({
				status,
				headers,
				contentType: 'application/json',
				body: JSON.stringify(body),
			});
		});
	}
	private emit(event: string, payload: object) {
		return this.page.evaluate(
			([e, p]) =>
				(window as never as { __IKENGA_E2E__: Host }).__IKENGA_E2E__.emit!(e as string, p),
			[event, payload] as const
		);
	}
	async agentWrites(name: string, body: string, by: string) {
		const now = this.pads.find((p) => p.name === name)!;
		Object.assign(now, { body, updated_by: by, updated_at: ++this.version });
		await this.emit('iyke://scratchpad-changed', {
			scope: SCOPE,
			name,
			action: 'append',
			updated_at: now.updated_at,
			by,
		});
	}
	/** `quietly`: the page isn't told, as when an event is lost. */
	async agentChanges(id: string, patch: object, by: string, quietly = false) {
		const now = this.todos.find((t) => t.id === id)!;
		Object.assign(now, patch, { updated_by: by, updated_at: ++this.version });
		if (!quietly) await this.emit('iyke://todo-changed', { scope: SCOPE, id, action: 'update' });
	}
}

const job = (id: string, label: string, schedule: string, state: object, more: object = {}) => ({
	id,
	label,
	schedule,
	schedule_dialect: '5f',
	timezone: 'UTC',
	enabled: true,
	command: id,
	mode: 'script',
	model: null,
	agent: null,
	_disabledReason: null,
	state: { lastStatus: 'ok', lastRunAtMs: NOW - 9 * HOUR, nextRunAtMs: NOW + 3 * HOUR, ...state },
	...more,
});
const JOBS = {
	ok: true,
	daemon_up: true,
	daemon_pid: 1,
	jobs: [
		job('catalogue-sync', 'Catalogue sync', '0 2 * * *', {
			lastStatus: 'error',
			lastDurationMs: 180_000,
		}),
		job('splits', 'Splits check', '0 * * * *', { nextRunAtMs: NOW + 20 * MIN }),
		job('sweep', 'Test sweep', '0 1 * * *', {}),
		job('digest', 'Label digest', '0 9 * * 1', { nextRunAtMs: null }, { enabled: false }),
	],
};
const KERNEL = {
	installed: [
		{
			id: 'com.royalti.tools',
			version: '1.0.0',
			ikenga_api: '5',
			enabled: true,
			compatible: true,
			installed_at: 0,
			install_path: '/pkgs/royalty',
			source: { kind: 'local' },
		},
	],
	registries: {
		cron: {
			count: 1,
			entries: [
				{
					pkg_id: 'com.royalti.tools',
					cron_id: 'exchange-rates',
					expr: '0 0 6 * * *',
					handler: 'event:fx',
				},
			],
		},
	},
	api_version: 5,
};
const ASK = {
	id: 1,
	kind: 'permission',
	title: 'claude wants to run a command',
	body: 'bun run db:migrate',
	source: 'iyke.hooks',
	dedupeKey: null,
	count: 1,
	createdAt: NOW - 2 * MIN,
	updatedAt: NOW - 2 * MIN,
	readAt: null,
	resolvedAt: null,
	projectId: MOCK_SEAT_PROJECT.id,
	action: {
		kind: 'permission.decide',
		requestId: 'r-1',
		terminalId: 'e2e-term-3',
		ask: { tool: 'Bash', text: 'bun run db:migrate', clipped: false, says: null, cwd: '/work' },
	},
};
const BASE: MockResponses = {
	chi_list: [],
	...seatResponses(),
	...seatTerminalResponses(),
	notifications_list: { __byArg: { key: 'needsYou', values: { true: [ASK] }, fallback: [] } },
	project_artifacts_scan: artifactScan([]),
	pkg_kernel_status: KERNEL,
	pkg_preview_manifest: {},
	agent_ops_list_jobs: JOBS,
	agent_ops_tail_run: {
		ok: true,
		running: false,
		status: 'done',
		startedAtMs: NOW,
		mode: 'script',
		chunk: 'step 3 of 5: fetch releases\n429 from registry\nstopped after 4 tries\n',
		nextOffset: 70,
		eof: true,
	},
	agent_ops_upsert_job: { ok: true },
	agent_ops_run_now: { ok: false, code: 'error', error: 'already running' },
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
	const bridge = new Bridge(page);
	await bridge.install();
	await page.goto(to, { waitUntil: 'domcontentloaded' });
	await expect(page.getByTestId('needs-you-button')).toBeVisible({ timeout: 60_000 });
	return bridge;
}

/** By the pane's own address: a reload brings back the saved layout instead. */
async function visit(page: Page, to: string) {
	const address = page.getByRole('textbox', { name: 'Address' }).first();
	await address.fill(to);
	await address.press('Enter');
}

async function shot(page: Page, info: TestInfo, name: string) {
	const dir = process.env.WORK_LISTS_SCREENSHOT_DIR;
	await page.screenshot({ path: dir ? path.join(dir, name) : info.outputPath(name) });
}
/** Nothing in it sticks out sideways, and no words are under 12 px. */
async function fitsAndReads(page: Page, testId: string) {
	await expect
		.poll(() =>
			page.getByTestId(testId).evaluate((el) => {
				const limit = el.getBoundingClientRect().right + 1;
				const all = [...el.querySelectorAll('*')].filter((c) => c.getClientRects().length > 0);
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
const row = (page: Page, id: string) => page.locator(`[data-row="${id}"]`);

test.describe('to-dos', () => {
	test('groups, giving one out, finishing one and undoing it', async ({ page }) => {
		const bridge = await boot(page, '/todos');
		const blocked = page.locator('[data-group="blocked"]');
		await expect(blocked.locator('[data-row]')).toHaveCount(2);
		await expect(row(page, 'note')).toContainText('@docs has it. Waits for “Review WP-64 diff”');
		await expect(row(page, 'review')).toContainText('From @lead, for you');

		await row(page, 'owner').getByRole('button', { name: /^Give/ }).click();
		await expect(page.getByText('It doesn’t tell the agent.')).toBeVisible();
		await page.getByRole('menuitem', { name: '@docs' }).click();
		await expect(row(page, 'owner')).toContainText('@docs has it');

		await row(page, 'review').getByRole('button', { name: 'Done: Review WP-64 diff' }).click();
		// What waited for it is free again.
		await expect(page.locator('[data-group="open"]').locator('[data-row="note"]')).toBeVisible();
		await page.getByRole('button', { name: 'Undo' }).click();
		await expect(blocked.locator('[data-row="note"]')).toBeVisible();
		expect(bridge.todos.find((t) => t.id === 'review')?.status).toBe('open');
	});

	test('an agent’s change shows by itself, and is never written over unseen', async ({ page }) => {
		const bridge = await boot(page, '/todos');
		await expect(row(page, 'status')).toBeVisible();
		await bridge.agentChanges('status', { status: 'blocked' }, '@docs');
		await expect(page.locator('[data-group="blocked"] [data-row="status"]')).toBeVisible();

		await bridge.agentChanges('review', { status: 'cancelled' }, '@lead', true);
		await row(page, 'review').getByRole('button', { name: /^Done/ }).click();
		await expect(page.getByText(/@lead changed it to “cancelled” meanwhile/)).toBeVisible();
		expect(bridge.todos.find((t) => t.id === 'review')?.status).toBe('cancelled');
	});

	test('a to-do that can’t be added keeps its words', async ({ page }) => {
		const bridge = await boot(page, '/todos');
		const box = page.getByRole('textbox', { name: 'New to-do' });
		await expect(row(page, 'owner')).toBeVisible();
		bridge.down = true;
		await box.fill('Call Harmattan');
		await box.press('Enter');
		await expect(page.getByText(/Not added: Ikenga’s local service didn’t answer/)).toBeVisible();
		await expect(box).toHaveValue('Call Harmattan');
		bridge.down = false;
		await box.press('Enter');
		await expect(page.getByText('Call Harmattan')).toBeVisible();
		await expect(box).toHaveValue('');
	});

	test('Home and the sidebar show the same to-dos, and a row opens it', async ({ page }) => {
		const bridge = await boot(page, '/');
		const next = page.locator('[data-home-section="next"]');
		await expect(next).toContainText('7 to-dos');
		await expect(next.locator('li').first()).toContainText('Fix codex resume on restart');
		await bridge.agentChanges('resume', { status: 'done' }, '@scout');
		await expect(next).toContainText('6 to-dos');
		await next.getByText('Bring STATUS.md up to date').click();
		await expect(page.getByRole('complementary', { name: 'Details' })).toContainText(
			'Bring STATUS.md up to date'
		);
	});
});

test.describe('scratchpads', () => {
	const box = (page: Page) => page.getByRole('textbox', { name: 'rounding-notes' });
	const ADDED =
		'\nChecked 3 more statements. Same double rounding in each.\nTest that shows it: splits.rounding.test.ts\nRounding only at the end fixes all 14.';

	test('an agent adds lines while you type: both stay, and Keep both stores both', async ({
		page,
	}) => {
		const bridge = await boot(page, '/scratchpads');
		await page.getByText('rounding-notes').click();
		await expect(box(page)).toHaveValue(ROUNDING);
		await box(page).press('Control+End');
		await box(page).pressSequentially('\n\nAsk @lead');
		await bridge.agentWrites('rounding-notes', ROUNDING + ADDED, '@scout');
		await expect(page.getByText('@scout added 3 lines while you were typing')).toBeVisible();
		await box(page).pressSequentially(': only at the end?');
		await page.waitForTimeout(1500);
		expect(bridge.pads[0]!.body).toBe(ROUNDING + ADDED);
		await page.getByRole('button', { name: 'Keep both' }).click();
		await expect(page.getByText('Saved', { exact: true })).toBeVisible();
		expect(bridge.pads.find((p) => p.name === 'rounding-notes')?.body).toBe(
			`${ROUNDING}\n\nAsk @lead: only at the end?${ADDED}`
		);
	});

	test('what you typed survives a failed save and a reload', async ({ page }) => {
		const bridge = await boot(page, '/scratchpads');
		await page.getByText('rounding-notes').click();
		await expect(box(page)).toHaveValue(ROUNDING);
		bridge.down = true;
		await box(page).fill('new words');
		await expect(page.getByText('Couldn’t save this scratchpad')).toBeVisible();
		bridge.down = false;
		await page.reload({ waitUntil: 'domcontentloaded' });
		await page.getByTestId('scratchpads-page').getByText('rounding-notes').click();
		await expect(box(page)).toHaveValue('new words');
		await expect
			.poll(() => bridge.pads.find((p) => p.name === 'rounding-notes')?.body)
			.toBe('new words');
	});
});

test.describe('automations', () => {
	test('failed first, with what the last run said, and an honest Run now', async ({ page }) => {
		await boot(page, '/automations');
		await expect(page.locator('[data-group]').first()).toHaveAttribute('data-group', 'failed');
		await page.getByTestId('automations-page').getByText('Catalogue sync').click();
		const panel = page.getByRole('complementary', { name: 'Details' });
		await expect(panel).toContainText('429 from registry');
		await panel.getByRole('button', { name: /Run Catalogue sync now/ }).click();
		await expect(panel).toContainText('Couldn’t start it. already running');
		await panel.getByRole('button', { name: 'Edit' }).click();
		await expect(page.getByRole('textbox', { name: 'Name' })).toHaveValue('Catalogue sync');
	});

	test('with its scheduler stopped it says nothing starts by itself', async ({ page }) => {
		await boot(page, '/automations', {
			responses: { agent_ops_list_jobs: { ...JOBS, daemon_up: false } },
		});
		await expect(page.getByText('Automations are stopped')).toBeVisible();
	});
});

test('the Outbox page: a failed read is not "not installed"', async ({ page }) => {
	await boot(page, '/outbox/approvals', {
		responses: { pkg_kernel_status: { __error: 'kernel is busy' } },
	});
	const outbox = page.getByTestId('outbox-page');
	await expect(outbox).toContainText('Couldn’t read whether the Outbox is installed');
	await expect(outbox).not.toContainText('isn’t installed');
	await expect(outbox.getByRole('button', { name: 'Try again' })).toBeVisible();
});

for (const mode of ['dark', 'light'] as const) {
	test(`pictures (${mode})`, async ({ page }, info) => {
		const bridge = await boot(page, '/todos', { mode });
		await row(page, 'note').getByText('Send the Q3').click();
		await fitsAndReads(page, 'todos-page');
		await shot(page, info, `todos-${mode}.png`);

		await visit(page, '/automations');
		await page.getByTestId('automations-page').getByText('Catalogue sync').click();
		await expect(page.getByRole('complementary', { name: 'Details' })).toContainText('429');
		await fitsAndReads(page, 'automations-page');
		await shot(page, info, `automations-${mode}.png`);
		await page.getByRole('button', { name: 'New automation' }).click();
		await expect(page.getByRole('dialog')).toBeVisible();
		await shot(page, info, `automation-form-${mode}.png`);
		await page.keyboard.press('Escape');

		await visit(page, '/outbox/approvals');
		await expect(page.getByText('The Outbox isn’t installed')).toBeVisible();
		await shot(page, info, `outbox-missing-${mode}.png`);

		await page.setViewportSize({ width: 1024, height: 700 });
		await visit(page, '/scratchpads');
		await page.getByTestId('scratchpads-page').getByText('rounding-notes').click();
		const box = page.getByRole('textbox', { name: 'rounding-notes' });
		await expect(box).toHaveValue(ROUNDING);
		await box.press('Control+End');
		await box.pressSequentially('\n\nAsk @lead: round only at the end?');
		await bridge.agentWrites(
			'rounding-notes',
			`${ROUNDING}\nChecked 3 more statements.\nSame double rounding in each.\nFixing the end fixes all 14.`,
			'@scout'
		);
		await expect(page.getByText(/@scout added 3 lines/)).toBeVisible();
		await fitsAndReads(page, 'scratchpads-page');
		await shot(page, info, `scratchpads-${mode}.png`);
		await visit(page, '/todos');
		await expect(row(page, 'note')).toBeVisible();
		await fitsAndReads(page, 'todos-page');
		await shot(page, info, `todos-narrow-${mode}.png`);
	});
}
