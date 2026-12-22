// The People page's views, and where its neighbours went.

import { describe, expect, it } from 'vitest';

import { settingsSection } from '@/shell/settings/nav';
import { searchSettings } from '@/shell/settings/search';

import { PEOPLE_TABS } from './frame';

describe('People tabs', () => {
	it('are People, Links to files and Roles', () => {
		expect(PEOPLE_TABS.map((t) => t.to)).toEqual([
			'/settings/members',
			'/settings/links',
			'/settings/policies',
		]);
	});

	it('belong to the People page; the rest are pages of their own', () => {
		expect(settingsSection('members').id).toBe('people');
		expect(settingsSection('links').id).toBe('people');
		expect(settingsSection('policies').id).toBe('people');
		for (const id of ['profile', 'devices', 'audit']) expect(settingsSection(id).id).toBe(id);
	});

	it('do not let prototype keys alias anything', () => {
		expect(settingsSection('toString').id).toBe('appearance');
	});

	it('make App lock findable from settings search', () => {
		const hits = searchSettings('app lock');
		expect(hits.some((h) => h.sectionId === 'profile' && h.anchor === 'app-lock')).toBe(true);
	});

	it('make the audit log findable from settings search', () => {
		const hits = searchSettings('audit');
		expect(hits.some((h) => h.sectionId === 'audit')).toBe(true);
		const gaps = searchSettings('not recorded');
		expect(gaps.some((h) => h.anchor === 'audit-gaps')).toBe(true);
	});
});
