// The lines two texts differ in, with a few around them.

import type { ChangeRow } from '@/lib/tauri-cmd';

const AROUND = 3;
/** Two texts can have next to nothing in common, and working that out takes
 *  long. The page would stand still meanwhile. */
const LONG_MS = 1500;
/** More rows than anyone reads, and than a page draws quickly. */
export const ROWS_MAX = 5000;

export interface Compared {
	/** One list for each place they differ. */
	parts: ChangeRow[][];
	added: number;
	removed: number;
	/** There are more than is shown. */
	clipped: boolean;
}

/** `null`: too different to compare in reasonable time. */
export async function compare(before: string, after: string): Promise<Compared | null> {
	const { structuredPatch } = await import('diff');
	const patch = structuredPatch('', '', before, after, '', '', {
		context: AROUND,
		timeout: LONG_MS,
	});
	if (!patch) return null;
	const out: Compared = { parts: [], added: 0, removed: 0, clipped: false };
	let left = ROWS_MAX;
	for (const h of patch.hunks) {
		const rows: ChangeRow[] = [];
		let [was, is] = [h.oldStart, h.newStart];
		for (const line of h.lines) {
			const mark = line[0];
			if (mark === '\\') continue; // No newline at the end.
			if (mark === '+') out.added++;
			if (mark === '-') out.removed++;
			if (left-- > 0) {
				rows.push({
					mark: mark as ChangeRow['mark'],
					n: mark === '-' ? was : is,
					text: line.slice(1).replace(/\r$/, ''),
				});
			} else out.clipped = true;
			if (mark !== '+') was++;
			if (mark !== '-') is++;
		}
		if (rows.length > 0) out.parts.push(rows);
	}
	return out;
}
