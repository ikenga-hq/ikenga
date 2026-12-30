import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { isKeptTable } from './kept-tables';
import { manifestLines } from './permission-words';

const list = (name: string) => {
	const rust = readFileSync('src-tauri/src/pkg/db_tables.rs', 'utf8');
	const body = new RegExp(`pub const ${name}: [^=]+= &\\[([^\\]]+)\\]`).exec(rust)?.[1] ?? '';
	return [...body.matchAll(/"(\w+)"/g)].map((m) => m[1]);
};

it('knows the tables no package gets, as the app does', () => {
	const [kept, open] = [list('KEPT'), list('OPEN')];
	expect(kept).toContain('pkg_settings');
	expect(open).toContain('tasks');
	expect(kept.filter((t) => !isKeptTable(t))).toEqual([]);
	expect([...open, ...list('READ_ONLY')].filter(isKeptTable)).toEqual([]);
	const ours = readFileSync('src/lib/ngwa/kept-tables.ts', 'utf8');
	expect([...ours.matchAll(/^\t'(\w+)',$/gm)].map((m) => m[1])).toEqual(kept);
});

it('says of each table a package asks for whether it gets it', () => {
	const lines = manifestLines({ 'sqlite.tables': ['tasks', 'PKG_settings', 'sqlite_master', '*'] });
	const asks = 'Asks for a table Ikenga keeps to itself. It won’t get it';
	expect(lines.map((l) => [l.says, l.exact])).toEqual([
		['Use a table in Ikenga’s database', 'tasks'],
		[asks, 'PKG_settings'],
		[asks, 'sqlite_master'],
		[asks, '*'],
	]);
});
