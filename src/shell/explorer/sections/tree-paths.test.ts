import { expect, it } from 'vitest';
import { inTree, partsUnder } from './tree-paths';

it.each([
	['/w/shop', '/w/shop/src/a.ts', '/w/shop/src/a.ts', ['/w/shop/src']],
	['/w/shop/', '/w/shop/a.ts', '/w/shop/a.ts', []],
	// A `\` is a letter in a name here.
	['/w', '/w/a\\b/c', '/w/a\\b/c', ['/w/a\\b']],
	// Windows: the project's folder with `/`, as Ikenga keeps it.
	['C:/p', 'C:/p\\src\\a.ts', 'C:/p\\src\\a.ts', ['C:/p\\src']],
	['C:/p', '\\\\?\\C:\\p\\src\\a.ts', 'C:/p\\src\\a.ts', ['C:/p\\src']],
	['c:\\p\\', 'C:/p/src/in/a.ts', 'c:\\p\\src\\in\\a.ts', ['c:\\p\\src', 'c:\\p\\src\\in']],
	['//server/share/p', '\\\\server\\share\\p\\a.ts', '//server/share/p\\a.ts', []],
])('in %s, %s', (root, path, spelled, folders) => {
	expect(inTree(root, path)).toEqual({ path: spelled, folders });
});

it('knows what isn’t in it', () => {
	expect(partsUnder('/w/shop', '/w/shop2/a.ts')).toBeNull();
	expect(partsUnder('C:/p', 'D:\\p\\a.ts')).toBeNull();
	expect(partsUnder('/w', '/w')).toBeNull();
});
