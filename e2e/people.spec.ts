// People, devices and access, end to end in dark and light:
//
//   desktop (Tauri mock)   devices, pairing, people and roles on one computer,
//                          the header of every page here
//   T1 browser (/api/rpc)  sign-in, the account, people and invitations, one
//                          person, links to files, inviting, roles, a list that
//                          couldn't be read
//   paired phone           remote-client
//
// `e2e/seats.spec.ts` keeps the local states (profile, no paired device, audit,
// locked).
//
// Keyboard focus: every control a state offers draws D-05's focus ring, a
// solid 2 px outline (`people.html` `:focus-visible`).
//
// Screenshots go to `$IKENGA_E2E_SHOTS` when set, else to the test output dir.

import { expect, type Locator, type Page, type TestInfo, test } from '@playwright/test';

import { installRemoteMock } from './fixtures/remote-mock';
import {
	installTauriMock,
	invokedCommands,
	type MockResponses,
	seatResponses,
	setMockResponse,
} from './fixtures/tauri-mock';

type Mode = 'dark' | 'light';

const MIN = 60_000;
const NOW = Date.now();

function trackPageErrors(page: Page): string[] {
	const errors: string[] = [];
	page.on('pageerror', (err) => errors.push(err.stack ?? err.message));
	return errors;
}

function shotPath(testInfo: TestInfo, name: string): string {
	const dir = process.env.IKENGA_E2E_SHOTS;
	return dir ? `${dir.replace(/[\\/]$/, '')}/${name}` : testInfo.outputPath(name);
}

async function seed(page: Page, mode: Mode) {
	await page.emulateMedia({ colorScheme: mode });
	await page.addInitScript((m) => {
		localStorage.setItem('ikenga.gloss.seen', JSON.stringify(['ngwa', 'chi']));
		localStorage.setItem(
			'ikenga.theme',
			JSON.stringify({
				state: {
					theme: 'A',
					mode: m,
					density: 'comfortable',
					tintStrength: 'subtle',
					workspace: 'project',
				},
				version: 2,
			})
		);
	}, mode);
}

async function go(page: Page, path: string) {
	const address = page.getByRole('textbox', { name: 'Address' });
	await address.fill(path);
	await address.press('Enter');
}

/** Reach `el` from the keyboard (a Tab lands there), so `:focus-visible` holds. */
async function tabTo(page: Page, el: Locator) {
	await el.focus();
	await page.keyboard.press('Shift+Tab');
	await page.keyboard.press('Tab');
	await expect(el).toBeFocused();
}

/** D-05 `:focus-visible`: 2px solid. Polled: the shadcn buttons'
 *  `transition-all` animates the outline in. `clear` (a primary-filled
 *  control, whose fill is the ring's colour) also wants the design's
 *  `outline-offset: 1px` — flush, the ring vanishes into the fill. */
async function expectFocusRing(
	page: Page,
	el: Locator,
	opts: { clear?: boolean; unclipped?: boolean } = {}
) {
	await tabTo(page, el);
	await expect
		.poll(
			() =>
				el.evaluate((node) => {
					const cs = getComputedStyle(node);
					return { style: cs.outlineStyle, width: cs.outlineWidth };
				}),
			{ message: await el.evaluate((node) => node.outerHTML.slice(0, 120)) }
		)
		.toEqual({ style: 'solid', width: '2px' });
	if (opts.clear) {
		const offset = await el.evaluate((node) => getComputedStyle(node).outlineOffset);
		expect(
			Number.parseFloat(offset),
			'a primary-filled control needs an outline offset'
		).toBeGreaterThan(0);
	}
	if (opts.unclipped) {
		// The ring's outer edge (border box grown by offset + width) must sit
		// inside every clipping ancestor's padding box, or part of it is cut.
		const clipped = await el.evaluate((node) => {
			const cs = getComputedStyle(node);
			const grow = Number.parseFloat(cs.outlineOffset) + Number.parseFloat(cs.outlineWidth);
			const r = node.getBoundingClientRect();
			const ring = {
				left: r.left - grow,
				top: r.top - grow,
				right: r.right + grow,
				bottom: r.bottom + grow,
			};
			const cuts: string[] = [];
			for (let a = node.parentElement; a; a = a.parentElement) {
				const acs = getComputedStyle(a);
				if (acs.overflowX === 'visible' && acs.overflowY === 'visible') continue;
				const b = a.getBoundingClientRect();
				const left = b.left + a.clientLeft;
				const top = b.top + a.clientTop;
				const right = left + a.clientWidth;
				const bottom = top + a.clientHeight;
				const eps = 0.5;
				if (
					ring.left < left - eps ||
					ring.top < top - eps ||
					ring.right > right + eps ||
					ring.bottom > bottom + eps
				) {
					cuts.push(`${a.tagName.toLowerCase()}${a.id ? `#${a.id}` : ''}`);
				}
			}
			return cuts;
		});
		expect(clipped, 'the focus ring is clipped by').toEqual([]);
	}
}

// ── sample content (D-05 `people.html` placeholders) ───────────────────────

const STATUS_T0 = {
	tier: 't0',
	store: 'ok',
	principal: { principalId: 'p-ned', username: 'ned', isAdmin: false },
	credential: { via: 'operator', deviceId: 'host', tier: 'full' },
	caps: ['files', 'sessions', 'dispatch', 'approve', 'install', 'settings', 'secrets'],
	adminStrength: true,
	publicUrl: null,
	sharingEnabled: false,
	share: null,
};

const DEVICES = [
	{
		deviceId: 'host',
		kind: 'host',
		name: 'ned-desktop',
		platform: 'Windows 11',
		tier: 'full',
		pairedAt: 0,
		lastSeenAt: null,
		lastSeenAddr: null,
		liveSockets: 2,
		thisDevice: true,
	},
	{
		deviceId: 'd-macbook',
		kind: 'paired',
		name: 'ned-macbook',
		platform: 'macOS',
		tier: 'approve',
		pairedAt: NOW - 20 * 86_400_000,
		lastSeenAt: NOW - 2 * 60 * MIN,
		lastSeenAddr: '100.94.12.7',
		liveSockets: 1,
		thisDevice: false,
	},
	{
		deviceId: 'd-pixel',
		kind: 'paired',
		name: 'Pixel 9 · Chrome',
		platform: 'Android',
		tier: 'dispatch',
		pairedAt: NOW - 14 * 86_400_000,
		lastSeenAt: NOW - 4 * MIN,
		lastSeenAddr: '100.94.12.31',
		liveSockets: 0,
		thisDevice: false,
	},
];

/** A daemon on the tailnet, so the pair sheet draws its QR (D-14). */
const DAEMON = {
	available: true,
	host: '100.94.12.5',
	port: 1430,
	token: 'e2e',
	httpUrl: 'http://100.94.12.5:1430',
	wsUrl: 'ws://100.94.12.5:1430',
	pid: 4242,
	mode: 'persistent',
};

const TICKET = {
	pairingId: 'pair-1',
	code: 'K7P-42Q',
	expiresAt: NOW + 10 * MIN,
	pairUrl: 'http://100.94.12.5:1430/remote/pair#c=K7P-42Q',
	qrPayload: 'http://100.94.12.5:1430/remote/pair#c=K7P-42Q',
	cookieSecure: false,
};

const PAIR_REQUEST = {
	pairingId: 'pair-1',
	deviceName: 'Pixel 9 · Chrome',
	platform: 'Android',
	remoteAddr: '100.94.12.31',
	askedAt: NOW - 12_000,
	code: 'K7P-42Q',
	fingerprint: ['amber', 'otter', 'violin', 'harbor'],
	state: 'awaiting_host',
};

function desktopResponses(over: MockResponses = {}): MockResponses {
	return {
		...seatResponses(),
		access_status: STATUS_T0,
		access_devices_list: DEVICES,
		access_routing_get: { mode: 'any_approve', deviceId: null, deviceName: null },
		access_pair_pending: [],
		pty_daemon_info: DAEMON,
		access_members_list: { __error: 'requires_t1: sharing needs a T1 server' },
		// T0: the daemon answers §4.1's defaults (`access/policy.rs`).
		access_policy_get: POLICY,
		...over,
	};
}

async function bootDesktop(page: Page, mode: Mode, responses: MockResponses = {}) {
	const pageErrors = trackPageErrors(page);
	await seed(page, mode);
	await installTauriMock(page, { responses: desktopResponses(responses) });
	// The tailnet daemon answers its health probe.
	await page.route('http://100.94.12.5:1430/api/health', (route) =>
		route.fulfill({ json: { ok: true } })
	);
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await expect(page.getByRole('main')).toBeVisible({ timeout: MIN });
	await expect(page.locator('html')).toHaveAttribute('data-mode', mode);
	return pageErrors;
}

// T1: `ned` owns `royalti-co`, shared with three people and one pending invite.
const ME = {
	principal_id: '0b4f2c9e-7d1a-4e3b-9c8f-2a6d5e1f0c37',
	username: 'ned',
	is_admin: true,
};

const STATUS_T1 = {
	...STATUS_T0,
	tier: 't1',
	principal: { principalId: ME.principal_id, username: 'ned', isAdmin: true },
	credential: { via: 'session', deviceId: null, tier: 'full' },
	sharingEnabled: true,
};

const MEMBERS = {
	projectKey: `${ME.principal_id}/royalti-co`,
	projectName: 'royalti-co',
	owner: { principalId: ME.principal_id, username: 'ned' },
	counts: { members: 3, pendingInvites: 1 },
	members: [
		{
			principalId: 'p-ada',
			username: 'ada',
			role: 'operator',
			scope: 'project',
			artifactPath: null,
			expiresAt: null,
			addedAt: NOW - 20 * 86_400_000,
			lastActiveAt: NOW - 3 * MIN,
			weeklySpendCapCents: 2500,
		},
		{
			principalId: 'p-femi',
			username: 'femi',
			role: 'reviewer',
			scope: 'project',
			artifactPath: null,
			expiresAt: null,
			addedAt: NOW - 14 * 86_400_000,
			lastActiveAt: NOW - 26 * 60 * MIN,
			weeklySpendCapCents: null,
		},
		{
			principalId: 'p-tomi',
			username: 'tomi',
			role: 'guest',
			scope: 'artifact',
			artifactPath: 'plans/shell/board.html',
			expiresAt: NOW + 4 * 86_400_000,
			addedAt: NOW - 3 * 86_400_000,
			lastActiveAt: null,
			weeklySpendCapCents: null,
		},
	],
	invites: [
		{
			inviteId: 'inv-1',
			label: 'guest@example.com',
			mode: 'email',
			role: 'reviewer',
			scope: 'project',
			artifactPath: null,
			issuedAt: NOW - 2 * 60 * MIN,
			issuedBy: ME.principal_id,
			expiresAt: NOW + 6 * 86_400_000,
			memberExpiresAt: null,
			allowNewAccount: true,
			state: 'pending',
		},
	],
};

const POLICY = {
	matrix: {
		owner: {
			files: 'allowed',
			sessions: 'allowed',
			dispatch: 'allowed',
			approve: 'allowed',
			install: 'allowed',
			settings: 'allowed',
			secrets: 'allowed',
		},
		operator: {
			files: 'allowed',
			sessions: 'allowed',
			dispatch: 'allowed',
			approve: 'allowed',
			install: 'withheld',
			settings: 'withheld',
			secrets: 'never',
		},
		reviewer: {
			files: 'allowed',
			sessions: 'allowed',
			dispatch: 'withheld',
			approve: 'withheld',
			install: 'withheld',
			settings: 'withheld',
			secrets: 'never',
		},
		guest: {
			files: 'withheld',
			sessions: 'withheld',
			dispatch: 'withheld',
			approve: 'withheld',
			install: 'withheld',
			settings: 'withheld',
			secrets: 'never',
		},
	},
	ownerApprovalRequired: true,
};

const SHARES = [
	{
		projectKey: '0b4f2c9e-7d1a-4e3b-9c8f-2a6d5e1f0c99/harbour-site',
		ownerPrincipalId: '0b4f2c9e-7d1a-4e3b-9c8f-2a6d5e1f0c99',
		ownerUsername: 'mina',
		projectId: 'harbour-site',
		projectName: 'harbour-site',
		role: 'reviewer',
		scope: 'project',
		artifactPath: null,
		expiresAt: null,
		addedAt: NOW - 5 * 86_400_000,
	},
];

const LINK = {
	linkId: 'l-1',
	name: 'statement-q3.md',
	path: '/home/ned/royalti-co/reports/statement-q3.md',
	previewKind: 'text',
	createdAt: NOW - 86_400_000,
	expiresAt: NOW + 6 * 86_400_000,
	revokedAt: null,
	revokedReason: null,
	hasPasscode: true,
	lockedUntil: null,
	openCount: 3,
	downloadCount: 1,
	firstOpenedAt: NOW - 3_600_000,
	lastOpenedAt: NOW - 600_000,
	state: 'live',
	ownerPrincipalId: 'p-ada',
	ownerUsername: 'ada',
};
const LINKS = [
	LINK,
	{
		...LINK,
		linkId: 'l-2',
		name: 'split-table-final-with-corrections-from-legal-v7.pdf',
		path: '/home/ned/royalti-co/reports/2026/split-table-final-with-corrections-from-legal-v7.pdf',
		expiresAt: NOW + 2 * 86_400_000,
		lockedUntil: NOW + 900_000,
		openCount: 0,
		downloadCount: 0,
		firstOpenedAt: null,
		lastOpenedAt: null,
		state: 'locked',
	},
	{
		...LINK,
		linkId: 'l-3',
		name: 'cover-draft.png',
		path: '/home/ned/royalti-co/artifacts/cover-draft.png',
		expiresAt: NOW - 86_400_000,
		hasPasscode: false,
		openCount: 11,
		downloadCount: 0,
		lastOpenedAt: NOW - 4 * 86_400_000,
		state: 'expired',
	},
];

/** Everyone on the server, as its owner sees them. */
const NED = {
	principalId: ME.principal_id,
	username: 'ned',
	isAdmin: true,
	isYou: true,
	state: 'on',
	endedAt: null,
	endedBy: null,
	workStopped: false,
	keysRemoved: false,
	removed: { savedKeys: 0, givenKeys: 0, signIns: [] as string[] },
	agentsOff: false,
	agents: 0,
	leaving: null as { total: number; left: number } | null,
	devices: 1,
	pendingInvites: 1,
	outsideLinks: 0,
	pausedLinks: 0,
	filesDeleted: false,
	sharedProjects: [],
};
const TOBI = {
	...NED,
	principalId: 'p-tobi',
	username: 'tobi',
	isAdmin: false,
	isYou: false,
	devices: 2,
	outsideLinks: 3,
	sharedProjects: [
		{ projectId: 'site', name: 'site', people: ['nkem'] },
		{ projectId: 'mail', name: 'mail', people: ['nkem'] },
	],
};
const ENDED = {
	...TOBI,
	state: 'ended',
	endedAt: NOW,
	endedBy: 'ned',
	workStopped: true,
	keysRemoved: true,
	removed: { savedKeys: 2, givenKeys: 1, signIns: ['Claude', 'Codex'] },
	agentsOff: true,
	agents: 2,
	leaving: { total: 6, left: 6 },
	devices: 0,
	pendingInvites: 0,
	outsideLinks: 0,
	pausedLinks: 3,
	filesDeleted: false,
};

/** What somebody whose access ended still has on the server. */
const KEPT = {
	endedAt: NOW,
	askAt: (NOW + 30 * 86_400_000) as number | null,
	due: false,
	deleteFrom: NOW + 30 * 86_400_000,
	keptBy: null as string | null,
	there: {
		projects: { files: 3_120, bytes: 2_469_606_195 },
		outside: { files: 412, bytes: 671_088_640 },
		records: { files: 96, bytes: 18_874_368 },
		elsewhere: 0,
	},
	trouble: null,
	deletingAt: null,
	deletedBy: null,
	deletedAt: null,
	gone: null,
	problem: null,
};

async function bootT1(
	page: Page,
	mode: Mode,
	opts: { signedIn?: boolean; responses?: MockResponses } = {}
) {
	const pageErrors = trackPageErrors(page);
	await seed(page, mode);
	const mock = await installRemoteMock(page, {
		tier: 't1',
		me: opts.signedIn === false ? null : ME,
		responses: {
			...seatResponses(),
			access_status: STATUS_T1,
			access_members_list: MEMBERS,
			access_policy_get: POLICY,
			access_shares_list: [],
			access_people_offers: { offers: [] },
			access_people_files: KEPT,
			access_people_handover: { projects: [], known: true, candidates: [] },
			access_devices_list: [DEVICES[0]],
			access_routing_get: { mode: 'any_approve', deviceId: null, deviceName: null },
			access_pair_pending: [],
			...(opts.responses ?? {}),
		},
	});
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	return { pageErrors, mock };
}

// ── desktop ────────────────────────────────────────────────────────────────

for (const mode of ['dark', 'light'] as const) {
	test.describe(`D-05 desktop — ${mode}`, () => {
		test(`devices: paired rows, what each may do, and the removal question (${mode})`, async ({
			page,
		}, testInfo) => {
			const pageErrors = await bootDesktop(page, mode, {
				access_device_set_tier: { ...DEVICES[2], tier: 'approve' },
				access_device_revoke: {},
			});
			await go(page, '/settings/devices');
			const devices = page.locator('[data-state="devices"]');
			await expect(devices).toBeVisible();
			const table = devices.getByRole('table', { name: 'Paired devices' });
			await expect(table.getByRole('row')).toHaveCount(4);
			await expect(table.getByRole('row', { name: /ned-desktop/ })).toContainText('This computer');
			await expect(table.getByRole('row', { name: /ned-macbook/ })).toContainText('100.94.12.7');
			// The page's one main button sits beside its name.
			await expect(
				page.locator('.settings-page header').getByRole('button', { name: 'Pair a device' })
			).toBeVisible();
			await expect(devices.getByText('This computer and ned-macbook.')).toBeVisible();
			await page.screenshot({ path: shotPath(testInfo, `people-devices-paired-${mode}.png`) });

			const cap = devices.getByRole('button', { name: /What Pixel 9 · Chrome may do/ });
			await expectFocusRing(page, cap);
			await cap.click();
			const menu = page.getByRole('menu');
			await expect(menu.getByRole('menuitemradio')).toHaveCount(4);
			await expect(
				menu.getByRole('menuitemradio', { name: /^Watch and instruct/ })
			).toHaveAttribute('aria-checked', 'true');
			await page.screenshot({ path: shotPath(testInfo, `people-devices-capmenu-${mode}.png`) });
			await menu.getByRole('menuitemradio', { name: /^Watch, instruct and answer/ }).click();
			await expect
				.poll(async () =>
					(await invokedCommands(page)).filter((c) => c.cmd === 'access_device_set_tier')
				)
				.toEqual([
					{ cmd: 'access_device_set_tier', args: { deviceId: 'd-pixel', tier: 'approve' } },
				]);

			// Removing (§3.10): a question that starts on keeping it, then at once,
			// with no undo.
			const remove = table.getByRole('button', { name: 'Remove Pixel 9 · Chrome' });
			await expectFocusRing(page, remove);
			await remove.click();
			const confirm = page.locator('[data-state="devices-revoke"]');
			await expect(
				confirm.getByRole('heading', { name: 'Remove Pixel 9 · Chrome?' })
			).toBeVisible();
			await expect(confirm.getByRole('button', { name: 'Keep it' })).toBeFocused();
			await page.screenshot({ path: shotPath(testInfo, `people-devices-revoke-${mode}.png`) });
			await confirm.getByRole('button', { name: 'Remove' }).click();
			await expect(confirm).toHaveCount(0);
			expect((await invokedCommands(page)).map((c) => c.cmd)).toContain('access_device_revoke');
			await expect(page.getByRole('button', { name: 'Undo' })).toHaveCount(0);
			expect(pageErrors).toEqual([]);
		});

		test(`pair → pair-confirm: the code and QR, then the host confirm takes the keyboard (${mode})`, async ({
			page,
		}, testInfo) => {
			const pageErrors = await bootDesktop(page, mode, {
				access_pair_begin: TICKET,
				access_pair_decide: { device: { ...DEVICES[2], tier: 'dispatch' } },
			});
			await go(page, '/settings/devices');
			const devices = page.locator('[data-state="devices"]');
			await expect(devices.getByRole('table')).toBeVisible();
			await page.getByRole('button', { name: 'Pair a device' }).click();

			const sheet = page.locator('[data-state="pair"]');
			await expect(sheet).toHaveAttribute('data-pair', 'code');
			await expect(sheet.locator('[data-pair-code]')).toHaveText('K7P-42Q');
			await expect(sheet.getByRole('img', { name: 'QR code for the pairing link' })).toBeVisible();
			await expect(sheet).toContainText('Code works for');
			await expect(sheet.getByRole('status')).toHaveText('Waiting for a device');
			// The address never carries the code.
			await expect(sheet.locator('dl')).not.toContainText('#c=');
			// D-10: no iyke line in the footer.
			await expect(sheet).not.toContainText('iyke');
			await expectFocusRing(page, sheet.getByRole('button', { name: 'New code' }));
			await page.screenshot({ path: shotPath(testInfo, `people-pair-${mode}.png`) });

			// The phone typed the code and confirmed: the sheet hands over.
			await setMockResponse(page, 'access_pair_pending', [PAIR_REQUEST]);
			const confirm = page.locator('[data-state="pair-confirm"]');
			await expect(confirm).toBeVisible();
			await expect(sheet).toHaveCount(0);
			await expect(
				confirm.getByRole('heading', { name: 'Does the other device show these words?' })
			).toBeVisible();
			await expect(confirm.locator('[data-row="fingerprint"]')).toHaveText(
				/amber\s+otter\s+violin\s+harbor/
			);

			// WP-74b R1: focus lands on the confirm (not on the frame behind it,
			// not on a button a stray Enter would press) …
			const panel = confirm.locator('[data-pair-panel]');
			await expect(panel).toBeFocused();
			// … the words are announced with it …
			const described = await panel.getAttribute('aria-describedby');
			expect(described).toBeTruthy();
			const text = await page.evaluate(
				(ids) =>
					ids
						.split(' ')
						.map((id) => document.getElementById(id)?.textContent ?? '')
						.join(' '),
				described ?? ''
			);
			expect(text).toMatch(/amber\s+otter\s+violin\s+harbor/);
			// … and Tab walks what it may do, Deny and pairing, and stays inside.
			const tier = confirm.getByRole('radio', { name: 'Watch and instruct' });
			await page.keyboard.press('Tab');
			await expect(tier).toBeFocused();
			await page.keyboard.press('ArrowDown');
			await expect(
				confirm.getByRole('radio', { name: 'Watch, instruct and answer' })
			).toBeFocused();
			await page.keyboard.press('ArrowUp');
			await expect(tier).toBeFocused();
			await page.keyboard.press('Tab');
			const deny = confirm.getByRole('button', { name: 'Deny' });
			await expect(deny).toBeFocused();
			await page.keyboard.press('Tab');
			const allow = confirm.getByRole('button', { name: 'They match, pair it' });
			await expect(allow).toBeFocused();
			// It is primary-filled: the ring must stand clear of it (F1).
			expect(
				await allow.evaluate((el) => {
					const cs = getComputedStyle(el);
					return {
						style: cs.outlineStyle,
						width: cs.outlineWidth,
						clear: Number.parseFloat(cs.outlineOffset) > 0,
					};
				})
			).toEqual({ style: 'solid', width: '2px', clear: true });
			for (let i = 0; i < 4; i++) {
				await page.keyboard.press('Tab');
				expect(
					await page.evaluate(
						() => !!document.activeElement?.closest('[data-state="pair-confirm"]')
					)
				).toBe(true);
			}
			await page.keyboard.press('Shift+Tab');
			await page.screenshot({ path: shotPath(testInfo, `people-pair-confirm-${mode}.png`) });
			await panel.screenshot({ path: shotPath(testInfo, `people-pair-confirm-panel-${mode}.png`) });

			await allow.focus();
			await page.keyboard.press('Enter');
			await expect(confirm).toHaveCount(0);
			await expect(page.locator('[data-pair-toast="ok"]')).toContainText(
				'Pixel 9 · Chrome is paired. It may watch and instruct.'
			);
			const decide = (await invokedCommands(page)).filter((c) => c.cmd === 'access_pair_decide');
			expect(decide.map((c) => c.args)).toEqual([
				{ pairingId: 'pair-1', decision: 'allow', tier: 'dispatch' },
			]);
			expect(pageErrors).toEqual([]);
		});

		test(`people on one computer: you, your devices, and what a server adds (${mode})`, async ({
			page,
		}, testInfo) => {
			const pageErrors = await bootDesktop(page, mode);
			await go(page, '/settings/members');
			const members = page.locator('[data-state="members"]');
			await expect(members).toBeVisible();
			await expect(
				members.getByRole('heading', { name: 'Inviting people needs an Ikenga server' })
			).toBeVisible();
			await expect(page.getByRole('button', { name: 'Invite someone' })).toHaveCount(0);
			await expect(members.locator('[data-paired-device]')).toHaveCount(2);
			await expectFocusRing(page, members.getByRole('link', { name: 'Manage ned-macbook' }));
			await page.screenshot({ path: shotPath(testInfo, `people-members-${mode}.png`) });
			expect(pageErrors).toEqual([]);
		});

		test(`roles on one computer: an example, with nothing to change (${mode})`, async ({
			page,
		}, testInfo) => {
			const pageErrors = await bootDesktop(page, mode);
			await go(page, '/settings/policies');
			const policies = page.locator('[data-state="policies"]');
			await expect(policies).toBeVisible();
			await expect(policies.locator('[data-matrix] [data-cell]')).toHaveCount(28);
			await expect(policies.getByRole('checkbox')).toHaveCount(0);
			await expect(policies.getByText('Roles need an Ikenga server')).toBeVisible();
			await page.screenshot({ path: shotPath(testInfo, `people-policies-t0-${mode}.png`) });
			expect(pageErrors).toEqual([]);
		});
	});
}

test.describe('D-05 header controls', () => {
	test('no scope switch, and no file or iyke controls (D-4, D-10)', async ({ page }) => {
		const pageErrors = await bootDesktop(page, 'dark', {
			access_audit_list: { rows: [], nextBefore: null },
		});
		for (const [tab, heading] of [
			['profile', 'Profile and app lock'],
			['devices', 'Phone and other devices'],
			['members', 'People'],
			['policies', 'People'],
			['audit', 'Audit log'],
		] as const) {
			await go(page, `/settings/${tab}`);
			await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
			await expect(page.locator('#scopeSw')).toHaveCount(0);
			// D-4: access data is not a file a principal opens; D-10: no iyke
			// verbs for People yet (§15 N-5).
			await expect(page.getByRole('button', { name: 'Open file' })).toHaveCount(0);
			await expect(page.getByRole('button', { name: 'Page menu' })).toHaveCount(0);
		}
		// People, Links to files and Roles are three views of one page.
		await go(page, '/settings/policies');
		await expect(page.locator('[data-state="policies"]')).toBeVisible();
		const views = page.getByRole('navigation', { name: 'People views' });
		await expect(views.getByRole('link', { name: 'Roles' })).toHaveAttribute(
			'aria-current',
			'page'
		);
		await views.getByRole('link', { name: 'Links to files' }).click();
		await expect(page.locator('[data-state="file-links"]')).toBeVisible();
		expect(pageErrors).toEqual([]);
	});
});

// ── Audit log ──────────────────────────────────────────────────────────────

const noon = new Date().setHours(12, 0, 0, 0);
let auditSeq = 40;
const entry = (kind: string, category: string, over: Record<string, unknown> = {}) => ({
	seq: auditSeq--,
	atMs: noon - (40 - auditSeq) * 60_000,
	kind,
	category,
	principalId: 'p-ada',
	actorName: 'ada',
	deviceId: 'd-iphone',
	deviceName: 'Ada’s iPhone',
	via: 'device',
	subjectPrincipalId: null,
	subjectName: null,
	subjectDeviceId: null,
	subjectDeviceName: null,
	projectKey: null,
	target: null,
	remoteAddr: null,
	userAgent: null,
	detail: {},
	...over,
});
const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0 Safari/537.36';
const inBrowser = {
	principalId: 'p-tobi',
	actorName: 'tobi',
	deviceId: null,
	deviceName: null,
	via: 'session',
	userAgent: CHROME,
	remoteAddr: '100.84.7.9',
};
const nobody = {
	principalId: null,
	actorName: null,
	deviceId: null,
	deviceName: null,
	via: 'system',
};
const yesterday = noon - 86_400_000;
const AUDIT_ROWS = [
	entry('permission.decided', 'permission', {
		target: 'Claude wants to use Bash',
		detail: { decision: 'allow_once' },
	}),
	entry('permission.decided', 'permission', {
		...inBrowser,
		target: 'Read ~/.ssh/config, outside the project',
		detail: { decision: 'deny' },
	}),
	entry('dispatch.sent', 'dispatch', { ...inBrowser, target: 'pty · 3', detail: { route: 'pty' } }),
	entry('invite.issued', 'people', {
		target: 'Jo Winter · guest',
		detail: { role: 'guest', scope: 'artifact' },
	}),
	entry('pair.allowed', 'pairing', { target: 'Ada’s iPhone', detail: { tier: 'approve' } }),
	entry('pair.failed', 'pairing', {
		...nobody,
		atMs: yesterday,
		remoteAddr: '100.84.7.3',
		detail: { reason: 'wrong_code' },
	}),
	entry('member.role_changed', 'people', {
		atMs: yesterday - 60_000,
		target: 'maximiliana.featherstone-oyelaran-de-la-cruz → Reviewer',
		detail: { from: 'operator', to: 'reviewer' },
	}),
	entry('link.opened', 'access', {
		...nobody,
		atMs: yesterday - 120_000,
		target: '01J9LINK',
		remoteAddr: '198.51.100.24',
		userAgent: 'Mozilla/5.0 (iPhone) Version/18.0 Safari/604.1',
		detail: { name: 'cover-draft.png', mode: 'view' },
	}),
];
const AUDIT_OLDER = [
	entry('auth.login_fail', 'access', {
		...nobody,
		atMs: yesterday - 3 * 86_400_000,
		principalId: 'p-ada',
		actorName: 'ada',
		remoteAddr: '203.0.113.200',
		userAgent: CHROME,
		detail: { reason: 'bad_password', username_tried: 'ada' },
	}),
];

for (const mode of ['dark', 'light'] as const) {
	test(`audit log on a server: sentences, older entries, filters and gaps (${mode})`, async ({
		page,
	}, testInfo) => {
		const { pageErrors, mock } = await bootT1(page, mode, {
			responses: { access_audit_list: { rows: AUDIT_ROWS, nextBefore: 33 } },
		});
		await go(page, '/settings/audit');
		const audit = page.locator('[data-state="audit"]');
		await expect(audit.locator('[data-seq]')).toHaveCount(8);
		await expect(page.locator('html')).toHaveAttribute('data-mode', mode);
		const today = audit.getByRole('table', { name: 'Today' });
		await expect(today.getByText('Let Claude use Bash')).toBeVisible();
		await expect(
			today.getByText('Made an invite for Jo Winter: Guest, for one file')
		).toBeVisible();
		const link = audit.getByRole('row', { name: /cover-draft\.png/ });
		await expect(link).toContainText('Someone with the link');
		await expect(link).toContainText('198.51.100.24');
		await expect(audit.getByText('3 entries loaded')).toBeVisible();
		await page.screenshot({ path: shotPath(testInfo, `audit-t1-${mode}.png`) });

		// Nothing smaller than 12 px on the page.
		const small = await audit.evaluate(
			(el) =>
				[...el.querySelectorAll('*')].filter(
					(n) =>
						[...n.childNodes].some((c) => c.nodeType === 3 && c.textContent?.trim()) &&
						Number.parseFloat(getComputedStyle(n).fontSize) < 12
				).length
		);
		expect(small).toBe(0);

		mock.respond('access_audit_list', { rows: AUDIT_OLDER, nextBefore: null });
		const more = audit.getByRole('button', { name: 'Load older entries' });
		await more.focus();
		await page.keyboard.press('Enter');
		await expect(audit.locator('[data-seq]')).toHaveCount(9);
		await expect(more).toHaveCount(0);
		await expect(audit.getByRole('status')).toBeFocused();
		await expect(audit.getByText('A wrong password was typed for ada')).toBeVisible();

		// Where someone looks for app lock, the page says it isn't there.
		await audit.getByLabel('Search the log').fill('lock');
		await expect(audit.getByText('Nothing matches')).toBeVisible();
		await expect(
			audit.getByText('Not recorded: locking and unlocking Ikenga in a browser.')
		).toBeVisible();
		await expect(page.getByRole('button', { name: 'Export all that match' })).toBeVisible();
		await page.screenshot({ path: shotPath(testInfo, `audit-gaps-${mode}.png`) });
		expect(pageErrors).toEqual([]);
	});

	test(`audit log: a damaged one, and the question before a repair (${mode})`, async ({
		page,
	}, testInfo) => {
		const pageErrors = await bootDesktop(page, mode, {
			access_status: {
				tier: 't0',
				store: 'degraded',
				brokenAtSeq: 33,
				principal: { principalId: 'p-ada', username: 'ada', isAdmin: false },
				credential: { via: 'operator', deviceId: 'host', tier: 'full' },
				caps: ['files', 'sessions', 'dispatch', 'approve', 'install', 'settings', 'secrets'],
				adminStrength: true,
				publicUrl: null,
				sharingEnabled: false,
				share: null,
			},
			access_audit_list: { rows: AUDIT_ROWS, nextBefore: null },
			access_audit_reseal: {},
		});
		await go(page, '/settings/audit');
		const audit = page.locator('[data-state="audit"]');
		await expect(audit.getByRole('alert')).toContainText('This log is damaged at entry 33');
		const open = audit.getByRole('button', { name: 'Repair the log…' });
		// A script's click does nothing; a real one asks.
		await open.evaluate((b: HTMLElement) => b.click());
		await expect(page.getByRole('dialog')).toHaveCount(0);
		await open.click();
		const dialog = page.getByRole('dialog', { name: 'Repair the log?' });
		await expect(dialog.getByRole('button', { name: 'Not now' })).toBeFocused();
		await page.screenshot({ path: shotPath(testInfo, `audit-damaged-${mode}.png`) });
		await page.keyboard.press('Tab');
		await page.keyboard.press('Enter');
		await expect(dialog).toHaveCount(0);
		await expect(page.getByText('The log is repaired.', { exact: false })).toBeVisible();
		expect(pageErrors).toEqual([]);
	});
}

// ── T1 browser ─────────────────────────────────────────────────────────────

for (const mode of ['dark', 'light'] as const) {
	test.describe(`D-05 T1 browser — ${mode}`, () => {
		test(`your account: who you are, a refused password, and signing out (${mode})`, async ({
			page,
		}, testInfo) => {
			const { pageErrors } = await bootT1(page, mode);
			await expect(page.getByRole('main')).toBeVisible({ timeout: MIN });
			await page.route('**/auth/password', (route) =>
				route.fulfill({ status: 401, json: { ok: false, code: 'invalid_credentials' } })
			);
			await go(page, '/settings/profile');
			const account = page.locator('[data-block="account"]');
			await expect(account).toContainText('Signed in as ned');
			await expect(account).toContainText(ME.principal_id);
			await expect(account).toContainText('Admin on 127.0.0.1');
			await page.screenshot({ path: shotPath(testInfo, `account-${mode}.png`) });

			await account.getByRole('button', { name: 'Change…' }).click();
			const dialog = page.getByRole('dialog', { name: 'Change your password' });
			await dialog.getByLabel('Current password').fill('not it');
			await dialog.getByLabel('New password', { exact: true }).fill('correct horse battery');
			await dialog.getByLabel('New password again').fill('correct horse battery');
			await page.keyboard.press('Enter');
			await expect(dialog.getByRole('alert')).toHaveText('That isn’t your current password.');
			await expect(dialog.getByLabel('Current password')).toHaveAttribute('aria-invalid', 'true');
			await page.screenshot({ path: shotPath(testInfo, `account-password-${mode}.png`) });
			await dialog.getByRole('button', { name: 'Cancel' }).click();

			const signOut = account.getByRole('button', { name: 'Sign out…' });
			await expectFocusRing(page, signOut);
			await signOut.click();
			const confirm = page.getByRole('dialog', { name: 'Sign out of this browser?' });
			await expect(confirm.getByRole('button', { name: 'Stay signed in' })).toBeFocused();
			await expect(confirm).toContainText('your paired devices stay paired');
			await page.screenshot({ path: shotPath(testInfo, `account-sign-out-${mode}.png`) });
			await page.keyboard.press('Enter');
			await expect(confirm).toHaveCount(0);
			expect(pageErrors).toEqual([]);
		});

		test(`people on a server: roles, removing with Undo, cancelling an invitation (${mode})`, async ({
			page,
		}, testInfo) => {
			const { pageErrors, mock } = await bootT1(page, mode, {
				responses: {
					access_member_set_role: {},
					access_member_remove: {},
					access_member_restore: {},
					access_invite_revoke: {},
					access_shares_list: SHARES,
				},
			});
			await expect(page.getByRole('main')).toBeVisible({ timeout: MIN });
			await go(page, '/settings/members');
			const members = page.locator('[data-state="members-shared"]');
			await expect(members).toBeVisible();
			const table = members.getByRole('table');
			await expect(table.locator('[data-member]')).toHaveCount(4);
			await expect(table.locator('[data-member="owner"]')).toContainText('You');
			await expect(table.locator('[data-member="owner"]')).toContainText('Fixed');
			await expect(table.locator('[data-member="guest"]')).toContainText('plans/shell/board.html');
			await expect(members.locator('[data-invite="pending"]')).toContainText('guest@example.com');
			await expect(members.getByText('harbour-site')).toBeVisible();
			await expect(
				page.locator('.settings-page header').getByRole('button', { name: 'Invite someone' })
			).toBeEnabled();
			await page.screenshot({ path: shotPath(testInfo, `people-members-shared-${mode}.png`) });

			// The owner's row has no menu; a member's opens (§4.2, §4.3).
			await expect(table.locator('[data-member="owner"]').getByRole('button')).toHaveCount(0);
			const role = table.getByRole('button', { name: /^femi’s role/ });
			await expectFocusRing(page, role);
			await role.click();
			const menu = page.getByRole('menu');
			await expect(menu.getByRole('menuitemradio')).toHaveText([/Operator/, /Reviewer/, /Guest/]);
			await page.screenshot({ path: shotPath(testInfo, `people-members-rolemenu-${mode}.png`) });
			await menu.getByRole('menuitemradio', { name: /^Operator/ }).click();
			await expect
				.poll(() => mock.calls.filter((c) => c.cmd === 'access_member_set_role').map((c) => c.args))
				.toEqual([{ projectId: 'royalti-co', principalId: 'p-femi', role: 'operator' }]);

			// Remove: a question, then ten seconds to undo (P-17).
			await table.getByRole('button', { name: 'Remove femi' }).click();
			const remove = page.locator('[data-state="members-remove"]');
			await expect(
				remove.getByRole('heading', { name: 'Remove femi from royalti-co?' })
			).toBeVisible();
			await expect(remove.getByRole('button', { name: 'Keep them' })).toBeFocused();
			await page.screenshot({ path: shotPath(testInfo, `people-members-remove-${mode}.png`) });
			mock.respond('access_members_list', {
				...MEMBERS,
				members: MEMBERS.members.filter((m) => m.principalId !== 'p-femi'),
			});
			await remove.getByRole('button', { name: 'Remove' }).click();
			const toast = page.locator('[data-member-toast="removed"]');
			await expect(toast).toContainText('femi no longer has access.');
			await expect(table.locator('[data-member]')).toHaveCount(3);
			await page.screenshot({ path: shotPath(testInfo, `people-members-undo-${mode}.png`) });
			await toast.getByRole('button', { name: 'Undo' }).click();
			await expect
				.poll(() => mock.calls.filter((c) => c.cmd === 'access_member_restore').map((c) => c.args))
				.toEqual([{ projectId: 'royalti-co', principalId: 'p-femi' }]);

			// Cancelling an invitation (§7.4): at once, with no undo.
			const cancel = members.getByRole('button', {
				name: 'Cancel invitation for guest@example.com',
			});
			await expectFocusRing(page, cancel);
			await cancel.click();
			await expect
				.poll(() => mock.calls.filter((c) => c.cmd === 'access_invite_revoke').map((c) => c.args))
				.toEqual([{ inviteId: 'inv-1' }]);
			expect(pageErrors).toEqual([]);
		});

		test(`ending somebody’s access, and bringing them back (${mode})`, async ({
			page,
		}, testInfo) => {
			const { pageErrors, mock } = await bootT1(page, mode, {
				responses: { access_people_list: { people: [NED, TOBI] } },
			});
			await expect(page.getByRole('main')).toBeVisible({ timeout: MIN });
			await go(page, '/settings/members');
			const people = page.locator('[data-state="server-people"]');
			await expect(people.locator('[data-server-person]')).toHaveCount(2);
			await expect(people.getByRole('button', { name: /access/ })).toHaveCount(1);
			await people.scrollIntoViewIfNeeded();
			await page.screenshot({ path: shotPath(testInfo, `end-access-people-${mode}.png`) });

			const end = people.getByRole('button', { name: 'End tobi’s access' });
			await expectFocusRing(page, end);
			await end.click();
			const ask = page.locator('[data-state="people-end"]');
			await expect(ask.getByText('nkem keeps reading the 2 projects tobi shares')).toBeVisible();
			await expect(ask.getByText('Their projects, conversations and files stay.')).toBeVisible();
			await expect(ask.getByRole('button', { name: 'Cancel' })).toBeFocused();
			await page.screenshot({ path: shotPath(testInfo, `end-access-question-${mode}.png`) });

			// A script's click does nothing; a person's does.
			const now = ask.getByRole('button', { name: 'End access now' });
			await now.evaluate((b: HTMLButtonElement) => b.click());
			expect(mock.calls.filter((c) => c.cmd === 'access_people_end')).toEqual([]);
			const half = { ...ENDED, keysRemoved: false, removed: NED.removed };
			mock.respond('access_people_end', half);
			mock.respond('access_people_list', { people: [NED, half] });
			await now.click();
			await expect(people.getByText('Ending tobi’s access isn’t finished')).toBeVisible();
			await expect(
				people.getByText('Some of their saved keys and AI sign-ins may still be on the server.')
			).toBeVisible();
			await people.getByRole('button', { name: 'Try again' }).scrollIntoViewIfNeeded();
			await page.screenshot({ path: shotPath(testInfo, `end-access-not-finished-${mode}.png`) });

			mock.respond('access_people_end', ENDED);
			mock.respond('access_people_list', { people: [NED, ENDED] });
			await people.getByRole('button', { name: 'Try again' }).click();
			await expect(people.getByRole('status')).toHaveText(
				'tobi no longer has access. Everything of theirs has stopped, and their saved keys and AI sign-ins are removed from the server.'
			);
			await expect(people.locator('[data-server-person="ended"]')).toContainText(
				'nkem can still read the 2 projects tobi shares.'
			);
			await expect(people.locator('[data-server-person="ended"]')).toContainText(
				'Removed 3 keys and the sign-ins to Claude and Codex.'
			);
			await page.screenshot({ path: shotPath(testInfo, `end-access-ended-${mode}.png`) });

			await people.getByRole('button', { name: 'Bring tobi back' }).click();
			const back = page.locator('[data-state="people-restore"]');
			await expect(back.getByText(/signs in with a new password and pairs/)).toBeVisible();
			await back.getByLabel('New password for tobi').fill('made-up-password-1');
			await back.getByLabel('New password again').fill('made-up-password-1');
			await page.screenshot({ path: shotPath(testInfo, `end-access-back-on-${mode}.png`) });
			const again = { ...TOBI, devices: 0, pendingInvites: 0, outsideLinks: 0, pausedLinks: 3 };
			mock.respond('access_people_restore', again);
			mock.respond('access_people_list', { people: [NED, again] });
			await back.getByRole('button', { name: 'Bring back' }).click();
			await expect(people.getByRole('status')).toHaveText(
				'tobi has access again, with the new password.'
			);
			expect(
				mock.calls
					.filter((c) => /^access_people_(end|restore)$/.test(c.cmd))
					.map((c) => [c.cmd, c.args])
			).toEqual([
				['access_people_end', { principalId: 'p-tobi' }],
				['access_people_end', { principalId: 'p-tobi' }],
				['access_people_restore', { principalId: 'p-tobi', password: 'made-up-password-1' }],
			]);
			expect(pageErrors).toEqual([]);
		});

		test(`what is left to do for somebody who left (${mode})`, async ({ page }, testInfo) => {
			const open = { answer: null, answeredAt: null, answeredBy: null };
			const items = [
				{ kind: 'everyone', name: 'OPENROUTER_API_KEY', ...open },
				{ kind: 'account', name: 'GITHUB_TOKEN', ...open },
				{ kind: 'service', name: 'github', ...open },
				{ kind: 'service', name: 'claude', ...open },
				{ kind: 'service', name: 'openai', ...open },
				{ kind: 'service', name: 'openrouter', ...open },
			];
			const { pageErrors, mock } = await bootT1(page, mode, {
				responses: {
					access_people_list: { people: [NED, ENDED] },
					access_people_leaving: { person: ENDED, list: { items, keysKnown: true } },
				},
			});
			await expect(page.getByRole('main')).toBeVisible({ timeout: MIN });
			await go(page, '/settings/members');
			const tobi = page.locator('[data-server-person="ended"]');
			await expect(tobi).toContainText('6 of 6 things left for you');
			await tobi.scrollIntoViewIfNeeded();
			await page.screenshot({ path: shotPath(testInfo, `leaving-row-${mode}.png`) });
			await tobi.getByRole('link', { name: 'What is left to do for tobi' }).click();

			const left = page.locator('[data-state="leaving"]');
			await expect(left.getByRole('heading', { name: 'tobi is leaving' })).toBeVisible();
			await expect(left.locator('[data-leaving-item="open"]')).toHaveCount(6);
			await page.screenshot({ path: shotPath(testInfo, `leaving-${mode}.png`) });

			// A script's click does nothing; a person's does.
			const done = left.getByRole('button', { name: 'OPENROUTER_API_KEY: replaced' });
			await expectFocusRing(page, done);
			await done.evaluate((b: HTMLButtonElement) => b.click());
			expect(mock.calls.filter((c) => c.cmd === 'access_people_leaving_answer')).toEqual([]);
			mock.respond('access_people_leaving_answer', {
				person: ENDED,
				list: {
					items: [
						{ ...items[0], answer: 'done', answeredAt: NOW, answeredBy: 'ned' },
						...items.slice(1),
					],
					keysKnown: true,
				},
			});
			await done.click();
			await expect(left.locator('[data-leaving-item="done"]')).toContainText('Replaced, says ned');
			await expect(left.getByRole('status')).toContainText('5 things are left for you');
			await left.getByLabel('Another place').scrollIntoViewIfNeeded();
			await page.screenshot({ path: shotPath(testInfo, `leaving-places-${mode}.png`) });
			expect(
				mock.calls.filter((c) => c.cmd === 'access_people_leaving_answer').map((c) => c.args)
			).toEqual([
				{
					principalId: 'p-tobi',
					kind: 'everyone',
					name: 'OPENROUTER_API_KEY',
					answer: 'done',
				},
			]);
			await left.getByRole('link', { name: 'People' }).click();
			await expect(tobi).toBeVisible();
			expect(pageErrors).toEqual([]);
		});

		test(`the projects of somebody who left get a new owner (${mode})`, async ({
			page,
		}, testInfo) => {
			const site = {
				projectId: 'site',
				name: 'Client website',
				state: 'open',
				to: null as { principalId: string; username: string } | null,
				toProject: null as string | null,
				offeredAt: null as number | null,
				doneAt: null as number | null,
				declinedBy: null,
				problem: null,
				copied: null as number | null,
				total: null as number | null,
				goingOn: null as number | null,
				readOnly: null as number | null,
				people: [{ principalId: 'p-nkem', username: 'nkem' }],
			};
			const notes = { ...site, projectId: 'notes', name: 'Notes', people: [] };
			const ned = { principalId: ME.principal_id, username: 'ned' };
			const list = (...projects: object[]) => ({
				projects,
				known: true,
				candidates: [ned, ...site.people, { principalId: 'p-ada', username: 'ada' }],
			});
			const { pageErrors, mock } = await bootT1(page, mode, {
				responses: {
					access_people_list: { people: [NED, ENDED] },
					access_people_leaving: { person: ENDED, list: { items: [], keysKnown: true } },
					access_people_handover: list(site, notes),
					access_people_handover_look: {
						bytes: 48_234_496,
						files: 1_204,
						keyFiles: ['.env', 'deploy/id_ed25519'],
						moreKeyFiles: false,
						wholeGit: true,
					},
				},
			});
			await expect(page.getByRole('main')).toBeVisible({ timeout: MIN });
			await go(page, '/settings/members?leaving=p-tobi');
			const left = page.locator('[data-state="leaving"]');
			const row = left.locator('[data-leaving-project]').filter({ hasText: 'Client website' });
			await expect(row).toContainText('nkem worked in it too');
			await row.getByRole('button', { name: 'Client website: choose a new owner' }).click();

			const dialog = page.locator('[data-state="new-owner"]');
			await expect(dialog).toContainText('1204 files, 46.0 MB');
			await expect(dialog).toContainText('deploy/id_ed25519');
			await expect(dialog.getByRole('button', { name: 'Offer it' })).toBeDisabled();
			await dialog.getByRole('radio', { name: 'You' }).check();
			await page.screenshot({ path: shotPath(testInfo, `new-owner-${mode}.png`) });
			const take = dialog.getByRole('button', { name: 'Take it over' });
			await take.evaluate((b: HTMLButtonElement) => b.click());
			const starts = () =>
				mock.calls.filter((c) => c.cmd === 'access_people_handover_start').map((c) => c.args);
			expect(starts()).toEqual([]);

			const copying = { ...site, state: 'copying', to: ned, copied: 12_058_624, total: 48_234_496 };
			const kept = { ...notes, state: 'kept' };
			mock.respond('access_people_handover_start', list(copying, notes));
			mock.respond('access_people_handover', list(copying, notes));
			await take.click();
			await expect(row).toContainText('Being copied to you. 11.5 MB of 46.0 MB.');
			expect(starts()).toEqual([{ principalId: 'p-tobi', projectId: 'site', to: ME.principal_id }]);
			mock.respond('access_people_handover_keep', list(copying, kept));
			mock.respond('access_people_handover', list(copying, kept));
			await left.getByRole('button', { name: 'Notes: keep it, but closed' }).click();
			await expect(left.locator('[data-leaving-project="kept"]')).toContainText('Notes');
			await row.scrollIntoViewIfNeeded();
			await page.screenshot({ path: shotPath(testInfo, `handover-${mode}.png`) });
			const done = {
				...copying,
				state: 'done',
				doneAt: NOW,
				toProject: 'site-2',
				goingOn: 3,
				readOnly: 1,
				people: [],
			};
			mock.respond('access_people_handover', list(done, kept));
			await expect(row).toContainText('Yours now');
			await expect(row.getByRole('button', { name: 'Open Client website' })).toBeVisible();
			await page.screenshot({ path: shotPath(testInfo, `handover-done-${mode}.png`) });
			expect(pageErrors).toEqual([]);
		});

		test(`the other files of somebody who left are kept, and deleted on a person’s word (${mode})`, async ({
			page,
		}, testInfo) => {
			const over = {
				...KEPT,
				endedAt: NOW - 31 * 86_400_000,
				askAt: NOW - 86_400_000,
				due: true,
				deleteFrom: NOW - 86_400_000,
			};
			const { pageErrors, mock } = await bootT1(page, mode, {
				responses: {
					access_people_list: { people: [NED, ENDED] },
					access_people_leaving: {
						person: { ...ENDED, leaving: { total: 1, left: 1 } },
						list: { items: [], keysKnown: true },
					},
					access_people_handover: { projects: [], known: true, candidates: [] },
				},
			});
			await expect(page.getByRole('main')).toBeVisible({ timeout: MIN });
			await go(page, '/settings/members?leaving=p-tobi');
			const row = page.locator('[data-leaving-files]');
			await expect(row).toContainText('Kept until');
			await expect(page.getByText('3120 files, 2.3 GB')).toBeVisible();
			await expect(page.getByRole('button', { name: 'Delete them…' })).toHaveCount(0);
			await row.scrollIntoViewIfNeeded();
			await page.screenshot({ path: shotPath(testInfo, `other-files-${mode}.png`) });
			await row.getByRole('button', { name: 'Change…' }).click();
			const keep = page.locator('[data-state="keep-files"]');
			await keep.getByRole('radio', { name: /Until you decide/ }).check();
			await page.screenshot({ path: shotPath(testInfo, `other-files-keep-${mode}.png`) });
			mock.respond('access_people_files_keep', over);
			mock.respond('access_people_files', over);
			await keep.getByRole('button', { name: 'Save' }).click();
			const args = (cmd: string) => mock.calls.filter((c) => c.cmd === cmd).map((c) => c.args);
			await expect(row).toContainText('Delete them, or keep them longer?');
			expect(args('access_people_files_keep')).toEqual([{ principalId: 'p-tobi', days: null }]);
			await page.screenshot({ path: shotPath(testInfo, `other-files-due-${mode}.png`) });

			await row.getByRole('button', { name: 'Delete them…' }).click();
			const dialog = page.locator('[data-state="delete-files"]');
			await expect(dialog.getByRole('button', { name: 'Keep them' })).toBeFocused();
			await page.screenshot({ path: shotPath(testInfo, `other-files-delete-${mode}.png`) });
			const yes = dialog.getByRole('button', { name: 'Delete for good' });
			await yes.evaluate((b: HTMLButtonElement) => b.click());
			expect(args('access_people_files_delete')).toEqual([]);
			const going = {
				...over,
				due: false,
				there: null,
				deletingAt: NOW,
				deletedBy: 'ned',
				gone: { files: 3_628, bytes: 3_159_569_203 },
			};
			mock.respond('access_people_files_delete', going);
			mock.respond('access_people_files', going);
			await yes.click();
			await expect(row).toContainText('Being deleted');
			expect(args('access_people_files_delete')).toEqual([{ principalId: 'p-tobi' }]);
			mock.respond('access_people_files', { ...going, deletedAt: NOW });
			await expect(row).toContainText('Deleted for good');
			await expect(page.getByText('Nothing of tobi’s was deleted')).toHaveCount(0);
			await page.screenshot({ path: shotPath(testInfo, `other-files-deleted-${mode}.png`) });
			expect(pageErrors).toEqual([]);
		});

		test(`a project that is offered to you waits for your answer (${mode})`, async ({
			page,
		}, testInfo) => {
			const offer = {
				id: 'h1',
				name: 'Client website',
				from: 'tobi',
				offeredBy: 'ada',
				offeredAt: NOW,
				state: 'offered',
				projectId: null as string | null,
				copied: null as number | null,
				total: null as number | null,
			};
			const { pageErrors, mock } = await bootT1(page, mode, {
				responses: {
					access_people_list: { people: [NED] },
					access_people_offers: { offers: [offer] },
				},
			});
			await expect(page.getByRole('main')).toBeVisible({ timeout: MIN });
			await go(page, '/settings/members');
			const card = page.locator('[data-state="offers-to-you"]');
			await expect(card).toContainText('It was tobi’s, who no longer has access. ada asked you');
			await card.scrollIntoViewIfNeeded();
			await page.screenshot({ path: shotPath(testInfo, `offered-${mode}.png`) });
			const coming = { offers: [{ ...offer, state: 'copying', copied: 0, total: 0 }] };
			mock.respond('access_people_offer_answer', coming);
			mock.respond('access_people_offers', coming);
			await card.getByRole('button', { name: 'Client website: take it over' }).click();
			await expect(card).toContainText('On its way to you');
			mock.respond('access_people_offers', {
				offers: [{ ...offer, state: 'done', projectId: 'site-2' }],
			});
			await expect(card.getByRole('button', { name: 'Open Client website' })).toBeVisible();
			expect(
				mock.calls.filter((c) => c.cmd === 'access_people_offer_answer').map((c) => c.args)
			).toEqual([{ id: 'h1', take: true }]);
			expect(pageErrors).toEqual([]);
		});

		test(`a shared project whose owner has no access can be read only (${mode})`, async ({
			page,
		}, testInfo) => {
			const { pageErrors } = await bootT1(page, mode, {
				responses: {
					access_people_list: { people: [NED] },
					access_shares_list: [{ ...SHARES[0], ownerUsername: 'tobi', readOnly: true }],
				},
			});
			await expect(page.getByRole('main')).toBeVisible({ timeout: MIN });
			await go(page, '/settings/members');
			const shared = page.locator('[data-state="shared-with-you"]');
			await expect(shared).toContainText('You can only read it for now');
			await shared.getByRole('button', { name: /^Open/ }).click();
			await expect(page.locator('[data-state="share-mode"]')).toContainText(
				'tobi no longer has access to this server.',
				{ timeout: MIN }
			);
			await page.screenshot({ path: shotPath(testInfo, `end-access-teammate-${mode}.png`) });
			expect(pageErrors).toEqual([]);
		});

		test(`one person: their name on the page, and what an admin sees (${mode})`, async ({
			page,
		}, testInfo) => {
			const { pageErrors, mock } = await bootT1(page, mode, {
				responses: {
					access_status: { ...STATUS_T1, fileLinksEnabled: true },
					access_file_links_admin_list: { links: LINKS.slice(0, 2) },
					fs_roots_list: ['/home/ada', '/srv/catalogue/masters-2026'],
				},
			});
			await expect(page.getByRole('main')).toBeVisible({ timeout: MIN });
			await go(page, '/settings/members');
			await page.getByRole('link', { name: 'ada' }).click();
			const person = page.locator('[data-state="person"]');
			await expect(person.getByRole('heading', { level: 1, name: 'ada' })).toBeVisible();
			await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
			await expect(person).toContainText('2 links are on');
			await expect(person).toContainText('/srv/catalogue/masters-2026');
			expect(mock.calls.filter((c) => c.cmd === 'fs_roots_list').map((c) => c.args)).toContainEqual(
				{ principal: 'ada' }
			);
			await page.screenshot({ path: shotPath(testInfo, `people-person-${mode}.png`) });
			await person.getByRole('link', { name: 'People' }).click();
			await expect(page.locator('[data-state="members-shared"]')).toBeVisible();
			expect(pageErrors).toEqual([]);
		});

		test(`links to files: whose, turning one off, and nothing turned off by itself (${mode})`, async ({
			page,
		}, testInfo) => {
			const { pageErrors, mock } = await bootT1(page, mode, {
				responses: {
					access_status: { ...STATUS_T1, fileLinksEnabled: true },
					access_file_links_list: { links: LINKS },
					access_file_links_admin_list: { links: [] },
					access_file_link_revoke: { revoked: true },
				},
			});
			await expect(page.getByRole('main')).toBeVisible({ timeout: MIN });
			await go(page, '/settings/links');
			const links = page.locator('[data-state="file-links"]');
			await expect(links.locator('[data-link-state]')).toHaveCount(2);
			await links.getByRole('checkbox', { name: 'Show ended' }).check();
			await expect(links.locator('[data-link-state]')).toHaveCount(3);
			await page.screenshot({ path: shotPath(testInfo, `people-links-${mode}.png`) });
			await links.getByRole('button', { name: 'Turn off the link to statement-q3.md' }).click();
			const confirm = page.locator('[data-state="file-links-off"]');
			await expect(confirm.getByRole('button', { name: 'Keep it on' })).toBeFocused();
			await page.screenshot({ path: shotPath(testInfo, `people-links-off-${mode}.png`) });
			await page.keyboard.press('Escape');
			expect(mock.calls.filter((c) => c.cmd === 'access_file_link_revoke')).toEqual([]);
			expect(pageErrors).toEqual([]);
		});

		test(`inviting someone: who, role, reach and end; then the link, once (${mode})`, async ({
			page,
		}, testInfo) => {
			const { pageErrors, mock } = await bootT1(page, mode, {
				responses: {
					access_invite_issue: {
						inviteId: 'inv-2',
						url: '/remote/invite#t=example',
						expiresAt: NOW + 7 * 86_400_000,
						allowNewAccount: true,
					},
				},
			});
			await expect(page.getByRole('main')).toBeVisible({ timeout: MIN });
			await go(page, '/settings/members');
			await expect(page.locator('[data-state="members-shared"]')).toBeVisible();
			await page.getByRole('button', { name: 'Invite someone' }).click();
			const form = page.locator('[data-state="invite"]');
			await expect(
				form.getByRole('heading', { name: 'Invite someone to royalti-co' })
			).toBeVisible();
			await form.getByLabel('Who is it for?').fill('Lena Voss');
			await expect(form.locator('[data-what-they-get]')).toContainText(
				'Lena Voss can read files and watch sessions.'
			);
			// One file limits files, not requests: said before the link is made.
			await form.getByRole('radio', { name: 'Operator' }).check();
			await form.getByText('One file', { exact: true }).click();
			await expect(form.locator('[data-what-they-get]')).toContainText(
				'They can also answer agents’ requests for the whole project.'
			);
			await page.screenshot({ path: shotPath(testInfo, `people-invite-onefile-${mode}.png`) });
			await form.getByRole('radio', { name: 'Reviewer' }).check();
			await form.getByText('All of royalti-co', { exact: true }).click();
			const create = form.getByRole('button', { name: 'Create link' });
			await expectFocusRing(page, create, { clear: true });
			await page.mouse.move(0, 0);
			await page.screenshot({ path: shotPath(testInfo, `people-invite-${mode}.png`) });
			await create.click();
			const made = page.locator('[data-state="invite-created"]');
			await expect(
				made.getByRole('heading', { name: 'Send this link to Lena Voss' })
			).toBeVisible();
			await expect(made.getByRole('button', { name: 'Copy link' })).toBeFocused();
			// A click beside it doesn't lose the only copy.
			await page.mouse.click(5, 5);
			await expect(made).toBeVisible();
			await page.screenshot({ path: shotPath(testInfo, `people-invite-made-${mode}.png`) });
			expect(mock.calls.find((c) => c.cmd === 'access_invite_issue')?.args).toMatchObject({
				projectId: 'royalti-co',
				mode: 'link',
				inviteeLabel: 'Lena Voss',
				role: 'reviewer',
				scope: 'project',
			});
			expect(pageErrors).toEqual([]);
		});

		test(`roles on a server: one permission at a time, and no spending cap (${mode})`, async ({
			page,
		}, testInfo) => {
			const { pageErrors } = await bootT1(page, mode, {
				responses: { access_policy_set_owner_approval: {} },
			});
			await expect(page.getByRole('main')).toBeVisible({ timeout: MIN });
			await go(page, '/settings/policies');
			const policies = page.locator('[data-state="policies"]');
			await expect(policies).toBeVisible();
			await expect(policies.getByRole('checkbox')).toHaveCount(18);
			await expect(policies.locator('[data-matrix] [data-cell="never"]')).toHaveCount(3);
			// Nothing enforces a cap yet, so none is offered.
			await expect(policies.getByText(/spend/i)).toHaveCount(0);
			await expectFocusRing(
				page,
				policies.getByRole('checkbox', { name: 'Reviewer: Change files' })
			);
			const approval = policies.getByRole('switch', {
				name: 'Sensitive requests come only to the owner',
			});
			await expectFocusRing(page, approval);
			await page.mouse.move(0, 0);
			await page.screenshot({ path: shotPath(testInfo, `people-policies-${mode}.png`) });
			await approval.click();
			await expect(approval).not.toBeChecked();
			await expect(policies).toContainText('can answer all of these except secrets');
			expect(pageErrors).toEqual([]);
		});

		test(`people: a list that can’t be read is never "nobody" (${mode})`, async ({
			page,
		}, testInfo) => {
			const { pageErrors, mock } = await bootT1(page, mode, {
				responses: {
					access_invite_revoke: { __error: 'conflict: the invite was already accepted' },
				},
			});
			await expect(page.getByRole('main')).toBeVisible({ timeout: MIN });
			await go(page, '/settings/members');
			const members = page.locator('[data-state="members-shared"]');
			await expect(members).toBeVisible();
			mock.respond('access_members_list', { __error: 'internal: the store is busy' });
			await members.getByRole('button', { name: /^Cancel invitation/ }).click();
			await expect(members.locator('[data-load-failed]')).toContainText('This list is from');
			// Accepted meanwhile: it doesn't claim the invitation still works.
			await expect(members).toContainText('This changed in the meantime.');
			await expect(members).not.toContainText('still works');
			await expect(members.locator('[data-member]')).toHaveCount(4);
			await expect(members.getByRole('button', { name: /^Remove / })).toHaveCount(3);
			for (const b of await members.getByRole('button', { name: /^Remove / }).all()) {
				await expect(b).toBeDisabled();
			}
			await page.screenshot({ path: shotPath(testInfo, `people-stale-${mode}.png`) });
			expect(pageErrors).toEqual([]);
		});
	});
}

// ── paired phone ───────────────────────────────────────────────────────────

const STATUS_DEVICE = {
	...STATUS_T0,
	principal: { principalId: 'p-ned', username: 'royalti-co', isAdmin: false },
	credential: { via: 'device', deviceId: 'd-pixel', tier: 'approve' },
	caps: ['files', 'sessions', 'dispatch', 'approve'],
	adminStrength: false,
};

for (const mode of ['dark', 'light'] as const) {
	test(`remote-client: sessions, a live permission card, the dispatch bar (D-7) (${mode})`, async ({
		page,
	}, testInfo) => {
		const pageErrors = trackPageErrors(page);
		await seed(page, mode);
		await installRemoteMock(page, {
			tier: 't0',
			responses: {
				access_status: STATUS_DEVICE,
				access_routing_get: { mode: 'any_approve', deviceId: null, deviceName: null },
				pty_terminal_list: [
					{
						pty_id: 'pty-3',
						label: 'claude · session 3',
						title: '',
						argv: ['claude'],
						status: 'running',
						foreground_command: { name: 'claude' },
					},
				],
				chi_list: [
					{
						run_id: 'run-nightly',
						engine_id: 'claude-code',
						status: 'running',
						brief: 'nightly-pulse',
					},
				],
				notifications_list: [
					{
						id: 41,
						kind: 'permission',
						title: 'claude wants to read royalti-server-v2.6/.env',
						body: 'Read · royalti-server-v2.6/.env',
						action: null,
						source: 'engine.claude-code',
						dedupeKey: 'permission:acp:41',
						count: 1,
						createdAt: NOW - MIN,
						updatedAt: NOW - MIN,
						readAt: null,
						resolvedAt: null,
						can_decide: true,
						waiting_on: null,
						// An older server still says so; there is no such button.
						can_allow_always: true,
					},
				],
			},
		});
		await page.goto('/', { waitUntil: 'domcontentloaded' });
		const client = page.locator('[data-state="remote-client"]');
		await expect(client).toBeVisible({ timeout: MIN });
		await expect(page).toHaveURL(/\/remote$/);
		await expect(client.getByRole('region', { name: 'Sessions' })).toContainText(
			'claude · session 3'
		);
		const card = client.locator('[data-card="live"]');
		await expect(card).toContainText('claude wants to read');
		await expect(card.getByRole('button', { name: 'Allow once' })).toBeVisible();
		await expect(card.getByRole('button', { name: /always/i })).toHaveCount(0);
		await expect(client.locator('form[data-dispatch="enabled"]')).toBeVisible();
		await expectFocusRing(page, card.getByRole('button', { name: 'Allow once' }), { clear: true });
		await expectFocusRing(page, card.getByRole('button', { name: 'Deny' }));
		await page.mouse.move(0, 0);
		await page.screenshot({ path: shotPath(testInfo, `people-remote-client-${mode}.png`) });
		await client
			.locator('> div')
			.first()
			.screenshot({ path: shotPath(testInfo, `people-remote-client-box-${mode}.png`) });
		expect(pageErrors).toEqual([]);
	});
}

// The phone client's other screens: a conversation opened from a session row,
// a run opened from a notification tap, and the new-run form.
for (const mode of ['dark', 'light'] as const) {
	test(`remote-client: conversation, run and new-run screens at phone width (${mode})`, async ({
		page,
	}, testInfo) => {
		const pageErrors = trackPageErrors(page);
		await page.setViewportSize({ width: 390, height: 844 });
		await seed(page, mode);
		const run = {
			run_id: 'run-nightly',
			engine_id: 'codex',
			status: 'done',
			external_id: null,
			brief: 'Summarise the nightly test results',
		};
		const mock = await installRemoteMock(page, {
			tier: 't0',
			responses: {
				access_status: STATUS_DEVICE,
				access_routing_get: { mode: 'any_approve', deviceId: null, deviceName: null },
				notifications_list: [],
				pty_terminal_list: [
					{ terminal_id: 't1', pty_id: 'p1', label: 'api work', title: '', argv: ['claude'] },
					{ terminal_id: 't2', pty_id: 'p2', label: 'shell', title: '', argv: ['bash'] },
				].map((t) => ({ ...t, status: 'running', foreground_command: null })),
				pty_foreground_snapshot: {
					p1: { pid: 1, name: 'claude', args: ['claude', '--settings', '/d/claude-hooks-t1.json'] },
					p2: { pid: 2, name: 'bash', args: ['bash'] },
				},
				term_hooks_statusline_snapshot: { t1: { session_id: 'sess-1' } },
				chi_list: [run],
				chi_status: { run_id: run.run_id, status: 'done', output: '**All 412 tests passed.**' },
				claude_read_jsonl: [
					{ kind: 'session_init', sessionId: 'sess-1' },
					{ kind: 'user_text', text: 'Why does the login test fail?' },
					{ kind: 'text', delta: 'I will run it first.' },
					{ kind: 'tool_use', id: 'a', name: 'Bash', input: { command: 'bun test login' } },
					{
						kind: 'tool_result',
						id: 'a',
						output: '1 failed: expected 200, got 401',
						isError: true,
					},
					{ kind: 'tool_use', id: 'b', name: 'Read', input: { file_path: 'src/auth/login.ts' } },
					{ kind: 'tool_result', id: 'b', output: 'export function login() {}', isError: false },
					{
						kind: 'text',
						delta:
							'The token expires **before** the request is sent.\n\n1. `login()` reads a stale clock\n2. The server answers 401\n\n```ts\nconst now = Date.now();\n```',
					},
				],
				detect_agents: [
					{ id: 'claude-code', display: 'Claude Code', found: true, auth_status: 'signed_in' },
					{ id: 'codex', display: 'Codex', found: true, auth_status: 'signed_in' },
				],
				project_list: [{ id: 'shop', display_name: 'Shop', root_path: '/w/shop' }],
				project_get_active: { id: 'shop', display_name: 'Shop', root_path: '/w/shop' },
				chi_run: { run_id: run.run_id, status: 'running' },
			},
		});
		const shot = (name: string) =>
			page.screenshot({ path: shotPath(testInfo, `people-remote-${name}-${mode}.png`) });

		// A tap on "run finished", app closed.
		await page.goto('/automations?view=runs&push=run_finished&ref=run:run-nightly', {
			waitUntil: 'domcontentloaded',
		});
		const client = page.locator('[data-state="remote-client"]');
		await expect(client).toContainText('All 412 tests passed.', { timeout: MIN });
		await shot('run');
		await page.goBack();

		const sessions = client.getByRole('region', { name: 'Sessions' });
		await sessions.getByRole('button', { name: /shell/ }).click();
		await expect(sessions).toContainText('No agent is running in this terminal.');
		await shot('sessions');

		await sessions.getByRole('button', { name: /api work/ }).click();
		const convo = client.locator('[data-section="conversation"]');
		await expect(convo).toContainText('Why does the login test fail?');
		await expect(convo.locator('details[open]')).toHaveCount(0);
		await shot('conversation');
		await convo.locator('summary').first().click();
		await expect(convo).toContainText('expected 200, got 401');
		await page.reload({ waitUntil: 'domcontentloaded' });
		await expect(convo).toContainText('Why does the login test fail?', { timeout: MIN });
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
		).toBe(true);
		await client.getByRole('button', { name: 'Back to sessions' }).click();

		await sessions.getByRole('button', { name: 'New run' }).click();
		const form = client.getByRole('form', { name: 'New run' });
		await expect(form.getByRole('combobox', { name: 'Project' })).toHaveValue('shop');
		await form.getByRole('textbox', { name: 'Prompt' }).fill('Update the changelog');
		await shot('new-run');
		mock.respond('chi_status', { run_id: run.run_id, status: 'awaiting_auth' });
		await form.getByRole('button', { name: 'Start run' }).click();
		await expect(client.getByRole('button', { name: 'Stop run' })).toBeVisible();
		await expect(client).toContainText('This run asked for permission');
		await shot('run-stuck');
		expect(mock.calls.find((c) => c.cmd === 'chi_run')?.args).toEqual({
			opts: { engineId: 'claude-code', prompt: 'Update the changelog', cwd: '/w/shop' },
		});
		expect(pageErrors).toEqual([]);
	});
}

const ownPart = { agentsSeenAt: NOW - 2 * MIN, restartNeeded: false, disabled: false };
const SERVER_ACCESS = {
	access_overview: {
		server: true,
		view: 'all',
		keys: [
			{ name: 'OPENAI_API_KEY', reach: 'everyone', personId: null },
			{ name: 'GITHUB_TOKEN', reach: 'account', personId: 'p-ada' },
			{ name: 'GITHUB_TOKEN', reach: 'account', personId: ME.principal_id },
		],
		ownKeys: [{ name: 'RESEND_API_KEY', scope: 'workspace', scopeId: null }],
		people: [
			{
				...ownPart,
				id: ME.principal_id,
				name: 'ned',
				me: true,
				agents: [{ name: 'lead', projects: 2 }],
				packages: [
					{
						id: 'com.e2e.pay',
						name: 'Payments',
						projectId: null,
						asks: [{ key: 'STRIPE_SECRET_KEY', way: 'start', state: 'missing', from: null }],
						mentions: [],
					},
				],
			},
			{
				...ownPart,
				id: 'p-ada',
				name: 'ada',
				me: false,
				agents: [
					{ name: 'writer', projects: 1 },
					{ name: 'nightly', projects: 3 },
				],
				agentsSeenAt: NOW - 3 * 24 * 60 * MIN,
				restartNeeded: true,
				packages: null,
			},
			{
				...ownPart,
				id: 'p-tunde',
				name: 'tunde',
				me: false,
				agents: [],
				agentsSeenAt: null,
				packages: null,
			},
		],
		unreadable: [],
	},
	access_key_log: {
		rows: [
			{
				seq: 4,
				atMs: NOW - 12 * MIN,
				kind: 'key.used',
				category: 'access',
				via: 'operator',
				subject: 'p-ada',
				subjectName: 'ada',
				target: 'GITHUB_TOKEN',
				detail: { scope: 'account', how: 'start' },
			},
			{
				seq: 3,
				atMs: NOW - 13 * MIN,
				kind: 'key.list_changed',
				category: 'access',
				via: 'operator',
				target: 'OPENAI_API_KEY',
				detail: { scope: 'everyone', how: 'added' },
			},
		],
		nextBefore: null,
		last: [
			{
				key: 'GITHUB_TOKEN',
				scope: 'account',
				scopeId: null,
				package: null,
				personId: 'p-ada',
				atMs: NOW - 12 * MIN,
			},
		],
	},
} as MockResponses;

for (const mode of ['dark', 'light'] as const) {
	test(`access on a server: people, their agents, and why (${mode})`, async ({
		page,
	}, testInfo) => {
		const { pageErrors } = await bootT1(page, mode, { responses: SERVER_ACCESS });
		await go(page, '/settings/access');
		const grid = page.getByRole('grid', { name: 'Who can use what' });
		await expect(grid).toBeVisible({ timeout: MIN });
		await page.screenshot({ path: shotPath(testInfo, `access-server-${mode}.png`) });

		// Set for everyone works inside the app, so no agent has it.
		await expect(grid.getByRole('button', { name: 'ada, OpenAI: Can use' })).toBeVisible();
		await expect(grid.getByRole('button', { name: '@writer, OpenAI: No key' })).toBeVisible();
		const square = grid.getByRole('button', { name: '@writer, GitHub: Can use' });
		await square.focus();
		await page.screenshot({ path: shotPath(testInfo, `access-server-grid-${mode}.png`) });
		await page.keyboard.press('Enter');
		const panel = page.getByRole('dialog', { name: '@writer and GitHub' });
		await expect(panel).toContainText('Set for ada on the server');
		// Counted from when this file was loaded, which can be minutes ago by now.
		await expect(panel).toContainText(/Last given out \d+ minutes ago/);
		await page.screenshot({ path: shotPath(testInfo, `access-server-panel-${mode}.png`) });
		await page.keyboard.press('Escape');
		await expect(panel).toHaveCount(0);
		await expect(square).toBeFocused();

		const log = page.locator('[data-setting="access-log"]');
		await log.scrollIntoViewIfNeeded();
		await expect(log).toContainText('OPENAI_API_KEY is now set for everyone');
		await page.screenshot({ path: shotPath(testInfo, `access-server-log-${mode}.png`) });

		// Phone width: a list by service, and nothing runs off the side.
		await page.setViewportSize({ width: 390, height: 844 });
		const list = page.getByTestId('access-by-service');
		await expect(list).toBeVisible();
		for (const anchor of ['access-services', 'access-grid', 'access-log']) {
			const wide = await page
				.locator(`[data-setting="${anchor}"]`)
				.evaluate((el) => el.scrollWidth - el.clientWidth);
			expect(wide, anchor).toBeLessThanOrEqual(0);
		}
		await page.locator('[data-setting="access-services"]').scrollIntoViewIfNeeded();
		await page.screenshot({ path: shotPath(testInfo, `access-server-phone-${mode}.png`) });
		await list.scrollIntoViewIfNeeded();
		await page.screenshot({ path: shotPath(testInfo, `access-server-phone-list-${mode}.png`) });
		expect(pageErrors).toEqual([]);
	});
}
