// Which of these did someone mean who typed an address that isn't there?

/** Letters to add, drop, change or swap with their neighbour to get from `a` to
 *  `b`. */
export function editDistance(a: string, b: string): number {
	let before: number[] = [];
	let last = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const row = [i];
		for (let j = 1; j <= b.length; j++) {
			const same = a[i - 1] === b[j - 1];
			let n = Math.min(
				(last[j] as number) + 1,
				(row[j - 1] as number) + 1,
				(last[j - 1] as number) + (same ? 0 : 1)
			);
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
				n = Math.min(n, (before[j - 2] as number) + 1);
			}
			row.push(n);
		}
		before = last;
		last = row;
	}
	return last[b.length] as number;
}

const parts = (path: string) => {
	const all = path.toLowerCase().split(/[\\/]/);
	const name = all.pop() ?? '';
	return { dir: all.join('/'), name, stem: name.replace(/^(.[^.]*)\..*$/, '$1') };
};

/** A few letters wrong in a long name, one in a short one. */
const allowed = (name: string) => Math.max(1, Math.min(3, Math.floor(name.length / 3)));

/** The `most` of `paths` closest to `typed`, best first. A name counts more than
 *  a folder: people misremember where a file is, too. */
export function closeMatches(typed: string, paths: readonly string[], most = 5): string[] {
	const want = parts(typed);
	const scored: { path: string; score: number }[] = [];
	for (const path of new Set(paths)) {
		const is = parts(path);
		if (Math.abs(is.stem.length - want.stem.length) > 3) continue;
		// `round.test.ts` for `ruond.ts`: the same thing's, though not itself.
		const byStem = editDistance(want.stem, is.stem);
		const byName = editDistance(want.name, is.name);
		if (Math.min(byStem, byName) > allowed(want.stem)) continue;
		const by = Math.min(byName, byStem + 0.5);
		const elsewhere =
			is.dir === want.dir ? 0 : 0.25 + Math.min(1, editDistance(want.dir, is.dir) / 20);
		scored.push({ path, score: by + elsewhere });
	}
	return scored
		.sort(
			(a, b) => a.score - b.score || a.path.length - b.path.length || (a.path < b.path ? -1 : 1)
		)
		.slice(0, most)
		.map((s) => s.path);
}

/** A typed address without a leading `/` or drive is one in the project. */
export function inProject(path: string, root: string | null | undefined): string {
	if (!root || /^([\\/~]|[a-z]:[\\/]|[a-z][a-z0-9+.-]+:\/\/)/i.test(path)) return path;
	return `${root.replace(/[\\/]+$/, '')}/${path.replace(/^\.\//, '')}`;
}
