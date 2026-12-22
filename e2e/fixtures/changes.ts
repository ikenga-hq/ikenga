// The work tree of the "Changes" board: three sessions and a change nobody
// reported, one file shared by two of them.

import type { ChangedFile, ChangePart, ChangesView, ChangeRow } from '../../src/lib/tauri-cmd';

export const LEAD = { id: 'e2e-term-3', seat: 'lead' };
export const REVIEW = { id: 'e2e-term-1', seat: 'review' };
export const DOCS = { id: 'e2e-term-2', seat: 'docs' };
export const HEAD = 'a41c9e2'.padEnd(40, '0');

const rows = (from: number, text: string, old = from): ChangeRow[] => {
	let [o, n] = [old, from];
	return text.split('\n').map((l) => {
		const mark = l[0] as ChangeRow['mark'];
		const at = mark === '-' ? o : n;
		if (mark !== '+') o++;
		if (mark !== '-') n++;
		return { mark, n: at, text: l.slice(1) };
	});
};

const part = (id: string, p: Partial<ChangePart>): ChangePart => ({
	id,
	kind: 'lines',
	oldStart: 0,
	oldLines: 0,
	newStart: 1,
	newLines: 0,
	ticked: false,
	who: [],
	...p,
});

const file = (path: string, f: Partial<ChangedFile>): ChangedFile => ({
	path,
	kind: 'edited',
	seen: `seen-${path}`,
	tick: 'out',
	differs: false,
	added: 0,
	removed: 0,
	opaque: null,
	lock: null,
	byPart: f.kind === undefined,
	parts: [],
	...f,
});

const ROUND_PARTS = [
	part('p1', {
		oldStart: 2,
		newStart: 3,
		newLines: 2,
		rows: rows(
			2,
			' \n+// Shares must add up to the total, to the cent.\n+// Throws if they don’t.\n export function settle(total: Cents, splits: Split[]) {'
		),
	}),
	part('p2', {
		oldStart: 7,
		oldLines: 3,
		newStart: 9,
		newLines: 4,
		ticked: true,
		who: [LEAD],
		rows: rows(
			8,
			'   let left = total - sum(out);\n-  while (left > 0) {\n-    out[left % out.length] += 1;\n-    left -= 1;\n+  for (const i of byRemainder(raw)) {\n+    if (left === 0) return out;\n+    out[i] += 1;\n+    left -= 1;\n   }',
			6
		),
	}),
	part('p3', {
		oldStart: 13,
		newStart: 16,
		newLines: 5,
		ticked: true,
		who: [LEAD],
		rows: rows(
			15,
			' }\n+\n+// Ties go to the first split listed.\n+function byRemainder(raw: number[]) {\n+  return order(raw).filter((i) => raw[i] > 0);\n+}'
		),
	}),
];

const bare = (parts: ChangePart[]) => parts.map(({ rows: _, ...p }) => p);

export const ROUND = file('src/splits/round.ts', {
	tick: 'part',
	added: 11,
	removed: 3,
	parts: bare(ROUND_PARTS),
});
export const ROUND_DETAIL = { file: { ...ROUND, parts: ROUND_PARTS }, hiddenRows: 0 };

export const MIGRATION = file('src/db/0042_split_remainder.sql', {
	kind: 'new',
	tick: 'in',
	added: 18,
	parts: [part('m', { newLines: 18, ticked: true, who: [LEAD] })],
});
export const TEST = file('src/splits/round.test.ts', {
	tick: 'in',
	added: 24,
	parts: [part('t', { oldStart: 40, newStart: 41, newLines: 24, ticked: true, who: [REVIEW] })],
});
export const LONG = file('src/splits/fix-three-way-split-drift-largest-remainder.test.ts', {
	kind: 'new',
	tick: 'in',
	added: 41,
	parts: [part('l', { newLines: 41, ticked: true, who: [REVIEW] })],
});
export const STATUS = file('STATUS.md', {
	added: 31,
	removed: 12,
	parts: [part('s', { oldStart: 8, oldLines: 12, newStart: 8, newLines: 31, who: [DOCS] })],
});

export function changes(files: ChangedFile[], more: Partial<ChangesView> = {}): ChangesView {
	return {
		state: 'ready',
		branch: 'fix/split-rounding',
		detached: false,
		head: HEAD,
		blocked: null,
		identity: true,
		locked: false,
		files,
		staged: `staged-${files.map((f) => f.tick).join()}`,
		committing: null,
		...more,
	};
}

export const FULL = changes([MIGRATION, ROUND, LONG, TEST, STATUS]);
