import { expect, it } from 'vitest';
import { leadsAway, pathKey, splitPath } from './spelling';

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

it('a path to another computer is known however it is written', () => {
	for (const far of [
		'\\\\srv\\share',
		'//srv/share',
		'\\/srv',
		'\\\\?\\UNC\\srv\\share',
		'\\??\\UNC\\srv\\share',
		'//',
		'///srv/x',
		' //srv/x',
		'//wsl.localhost.evil/x',
		'//./pipe/x',
	]) {
		expect(leadsAway(far, 'C:/p'), far).toBe(true);
	}
	for (const here of ['C:/a', '\\\\?\\C:\\a', '/home/a', 'a//b', '\\x', '//wsl$/Ubuntu/home', '']) {
		expect(leadsAway(here, 'C:/p'), here).toBe(false);
	}
	expect(leadsAway('//NAS/a', '\\\\nas\\b')).toBe(false);
	expect(leadsAway('//nas/a', '//srv/b')).toBe(true);
});
