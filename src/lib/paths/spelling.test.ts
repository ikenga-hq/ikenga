import { expect, it } from 'vitest';
import { pathKey, splitPath } from './spelling';

it('the ways Windows paths are spelled are one key', () => {
	for (const p of ['C:/p\\a\\b.html', 'c:\\p\\a\\b.html', '\\\\?\\C:\\p\\a\\b.html']) {
		expect(pathKey(p)).toBe('C:/p/a/b.html');
	}
	expect(pathKey('\\\\?\\UNC\\nas\\p\\a.html')).toBe(pathKey('\\\\nas\\p\\a.html'));
	expect(pathKey('//nas/p\\a.html')).toBe('//nas/p/a.html');
});

it('elsewhere a backslash is part of the name', () => {
	expect(pathKey('/p/a\\b.html')).toBe('/p/a\\b.html');
	expect(splitPath('/p/a\\b.html')).toEqual({ dir: '/p', sep: '/', name: 'a\\b.html' });
});

it('splits at the last separator and puts back what came', () => {
	expect(splitPath('C:/p\\a\\b.html')).toEqual({ dir: 'C:/p\\a', sep: '\\', name: 'b.html' });
	expect(splitPath('b.html')).toEqual({ dir: '.', sep: '/', name: 'b.html' });
});
