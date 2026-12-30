import { afterEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ isWindows: false, browser: false }));
vi.mock('@/lib/platform', async (orig) => ({
	...(await orig<typeof import('@/lib/platform')>()),
	get isWindows() {
		return platform.isWindows;
	},
}));
vi.mock('@/lib/transport', async (orig) => ({
	...(await orig<typeof import('@/lib/transport')>()),
	isBrowserHost: () => platform.browser,
}));

import { SETTINGS_NAV_GROUPS, SETTINGS_SECTIONS, settingsRoute } from './nav';
import { notHere, searchSettings, settingsHitPath } from './search';

afterEach(() => {
	platform.isWindows = false;
	platform.browser = false;
});

describe('the settings pages', () => {
	it('are nineteen, each in exactly one of four groups', () => {
		expect(SETTINGS_SECTIONS).toHaveLength(19);
		expect(SETTINGS_NAV_GROUPS.map((g) => g.label)).toEqual([
			'You',
			'Agents',
			'Connections',
			'Ikenga',
		]);
		const listed = SETTINGS_NAV_GROUPS.flatMap((g) => g.ids);
		expect([...listed].sort()).toEqual(SETTINGS_SECTIONS.map((s) => s.id).sort());
		expect(new Set(listed).size).toBe(19);
	});

	it('each have a setting to find, and every setting names its control', () => {
		for (const section of SETTINGS_SECTIONS) {
			expect(section.fields.length, section.id).toBeGreaterThan(0);
			for (const f of section.fields) {
				expect(f.anchor ?? f.field, `${section.id} › ${f.label}`).toBeTruthy();
			}
		}
	});
});

describe('settings search', () => {
	const ids = (q: string) => new Set(searchSettings(q).map((h) => h.sectionId));

	it('finds a setting by its old name too', () => {
		expect(ids('integrations')).toContain('services');
		expect(ids('supabase')).toContain('services');
		expect(ids('explorer')).toContain('layout');
		expect(ids('activity bar')).toContain('layout');
		expect(ids('theme')).toContain('appearance');
		expect(ids('consecration')).toContain('about');
		expect(ids('pending invites')).toContain('people');
		expect(ids('push')).toContain('notifications');
		expect(ids('shortcuts')).toContain('actions');
		expect(ids('budget')).toContain('spending');
		expect(ids('api key')).toContain('ai-accounts');
		expect(ids('openrouter')).toContain('ai-accounts');
		expect(ids('codex login')).toContain('ai-accounts');
	});

	it('matches every word, in any order', () => {
		expect(ids('restart terminals')).toContain('terminal');
		expect(searchSettings('restart zebra')).toEqual([]);
	});

	it('indexes names of controls in Secrets, never a value', () => {
		expect(ids('passphrase')).toContain('secrets');
		for (const hit of searchSettings('secrets')) {
			expect(`${hit.label} ${hit.help} ${hit.keywords}`).not.toMatch(/sk-|_KEY\b/);
		}
	});

	it('opens the page with the setting marked', () => {
		const lock = searchSettings('app lock')[0]!;
		expect(settingsHitPath(lock)).toBe('/settings/profile?show=app-lock');
		const roles = searchSettings('roles').find((h) => h.label === 'Roles')!;
		expect(settingsHitPath(roles)).toBe('/settings/policies?show=roles');
		expect(settingsRoute('actions')).toBe('/settings/actions/keys');
	});

	it('says why a setting isn’t on this computer', () => {
		const wsl = searchSettings('wsl distribution')[0]!;
		expect(notHere(wsl.only)).toBe('Only on Windows.');
		platform.isWindows = true;
		expect(notHere(wsl.only)).toBeNull();
		expect(notHere('browser')).toBe('Only when Ikenga is open in a browser.');
		platform.browser = true;
		expect(notHere('browser')).toBeNull();
		expect(notHere('desktop')).toBe('Only in the desktop app.');
		expect(notHere(undefined)).toBeNull();
	});

	it('finds nothing for nothing', () => {
		expect(searchSettings('   ')).toEqual([]);
	});
});
