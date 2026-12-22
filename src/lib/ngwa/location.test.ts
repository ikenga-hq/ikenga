import { describe, expect, it } from 'vitest';
import { groupFromParam, itemPath, ngwaPath, readNgwaLocation, viewFromParams } from './location';

describe('an Ngwa address', () => {
	it('names its place, filters and search', () => {
		expect(
			readNgwaLocation('/ngwa/installed?view=attention&kind=tools&scope=p1&search=a+b')
		).toEqual(
			expect.objectContaining({
				place: 'installed',
				view: 'attention',
				group: 'tools',
				scope: 'p1',
				search: 'a b',
			})
		);
		expect(readNgwaLocation('/ngwa')?.place).toBe('installed');
		expect(readNgwaLocation('/ngwa/store?from=git&trust=unsigned')).toMatchObject({
			from: 'git',
			trust: 'unsigned',
		});
	});

	it('is null anywhere else', () => {
		for (const p of ['/', '/ngwa-notes', '/pkg/com.x', '/ngwa/elsewhere', null]) {
			expect(readNgwaLocation(p)).toBeNull();
		}
	});

	it('an item id survives the round trip, odd characters and all', () => {
		const id = 'skill:project:my proj:a/b';
		expect(readNgwaLocation(itemPath(id, 'copies'))).toMatchObject({
			place: 'item',
			itemId: id,
			tab: 'copies',
		});
		expect(itemPath('com.ikenga.git', 'overview')).toBe('/ngwa/item/com.ikenga.git');
	});

	it('the old single kinds and package filters still mean something', () => {
		expect(groupFromParam('skill')).toBe('skills');
		expect(groupFromParam('mcps')).toBe('tools');
		expect(groupFromParam('engine')).toBe('engines');
		expect(groupFromParam('*')).toBeNull();
		expect(viewFromParams(undefined, 'updates')).toBe('updates');
		expect(viewFromParams(undefined, 'review')).toBe('attention');
		expect(viewFromParams(undefined, 'disabled')).toBe('off');
		expect(viewFromParams('nonsense', 'all')).toBe('all');
	});

	it('leaves empty filters out, and reads what the router quotes', () => {
		expect(ngwaPath('store', { kind: null, search: '' })).toBe('/ngwa/store');
		expect(readNgwaLocation('/ngwa/store?search=%2212%22')?.search).toBe('12');
	});
});
