import { expect, it } from 'vitest';
import type { ArtifactRow } from '@/lib/tauri-cmd';
import { familiesOf } from './families';

const row = (path: string, modified_at = 1): ArtifactRow => ({
	path,
	name: path,
	kind: null,
	version: null,
	starred: false,
	has_manifest: false,
	modified_at,
	size_bytes: 1,
});
const read = (...rows: ArtifactRow[]) => familiesOf(rows).map((f) => f.versions.map((v) => v.path));

it('one row for a page and its versions, the plain name in front', () => {
	const rows = [
		row('/p/a-v2.html', 9),
		row('/p/a.html', 5),
		row('/p/a-v3.html', 7),
		row('/p/b.html'),
	];
	expect(read(...rows)).toEqual([['/p/a.html', '/p/a-v2.html', '/p/a-v3.html'], ['/p/b.html']]);
	expect(familiesOf(rows)[0]?.changedAt).toBe(9);
});

it('versions with no plain page are led by the one changed last', () => {
	expect(read(row('/p/a-v2.html', 1), row('/p/a-v3.html', 2))).toEqual([
		['/p/a-v3.html', '/p/a-v2.html'],
	]);
});

it('never hides one artifact behind another that only shares a name and a year', () => {
	expect(read(row('/p/board-2024.html'), row('/p/board-2025.html'))).toEqual([
		['/p/board-2024.html'],
		['/p/board-2025.html'],
	]);
	// Beside a plain `board`, the studio's rule holds.
	expect(read(row('/p/board.html'), row('/p/board-2025.html'))).toHaveLength(1);
});

it('keeps folders and file types apart, and knows the older version folder', () => {
	expect(read(row('/p/x/a.html'), row('/p/y/a-v2.html'), row('/p/x/a-v2.htm'))).toHaveLength(3);
	expect(read(row('/p/a/draft.html'), row('/p/a.html'), row('/p/a/other.html'))).toEqual([
		['/p/a.html', '/p/a/draft.html', '/p/a/other.html'],
	]);
});

it('loses nothing: every file is in exactly one row', () => {
	const paths = ['a', 'a-v2', 'a_3', 'a/x', 'a/x-v2', 'b-v1', 'b-2', 'c-2020', 'c-2021-v2', 'd'];
	const rows = paths.map((p) => row(`/p/${p}.html`));
	expect(
		read(...rows)
			.flat()
			.sort()
	).toEqual(rows.map((r) => r.path).sort());
});

it('groups Windows paths the same way', () => {
	const w = (p: string) => row(`C:/p\\${p}`);
	expect(
		read(
			w('x\\a.html'),
			w('x\\a-v2.html'),
			w('y\\a-v2.html'),
			w('x\\a\\draft.html'),
			w('b-v2\\c.html')
		)
	).toEqual([
		['C:/p\\x\\a.html', 'C:/p\\x\\a-v2.html', 'C:/p\\x\\a\\draft.html'],
		['C:/p\\y\\a-v2.html'],
		['C:/p\\b-v2\\c.html'],
	]);
});
