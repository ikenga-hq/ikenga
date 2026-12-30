// Text to rows: which sign separates the cells, and RFC 4180 with the liberties that
// real files take.

/** In the order they win when two fit equally well. A comma comes last: it is also in
 *  the numbers of half the world. */
const SEPARATORS = ['\t', ';', '|', ','] as const;
export type Separator = (typeof SEPARATORS)[number];

/** Rows to judge by. */
const LOOK_AT = 50;
const LOOK_AT_SIGNS = 200_000;

/** The rows of `text`; at most `limit`. */
export function parseRows(text: string, separator: string, limit = Number.POSITIVE_INFINITY): string[][] {
	const rows: string[][] = [];
	const n = text.length;
	let at = 0;
	let row: string[] = [];
	while (at < n) {
		let cell: string;
		if (text[at] === '"') {
			// To the closing quote; two are one.
			let from = at + 1;
			cell = '';
			for (;;) {
				const q = text.indexOf('"', from);
				if (q === -1) {
					cell += text.slice(from);
					at = n;
					break;
				}
				cell += text.slice(from, q);
				if (text[q + 1] === '"') {
					cell += '"';
					from = q + 2;
					continue;
				}
				at = q + 1;
				break;
			}
		} else cell = '';
		// What stands up to the next separator: the cell, or what follows a quote.
		let end = at;
		while (end < n && text[end] !== separator && text[end] !== '\n') end++;
		let rest = text.slice(at, end);
		if (rest.endsWith('\r') && (end === n || text[end] === '\n')) rest = rest.slice(0, -1);
		row.push(cell + rest);
		at = end + 1;
		if (end >= n || text[end] === '\n') {
			rows.push(row);
			row = [];
			if (rows.length >= limit) return rows;
		} else if (at >= n) {
			// The file ends with a separator: one more cell, with nothing in it.
			row.push('');
			rows.push(row);
			row = [];
		}
	}
	return rows;
}

const isEmpty = (row: string[]) => row.length === 1 && row[0] === '';

/** The separator that cuts the first rows most evenly. */
export function findSeparator(text: string): Separator {
	let best: Separator = ',';
	let bestShare = 0;
	let bestWidth = 1;
	for (const s of SEPARATORS) {
		const start = text.slice(0, LOOK_AT_SIGNS);
		const rows = parseRows(start, s, LOOK_AT).filter((r) => !isEmpty(r));
		// The last one may be cut through.
		if (text.length > start.length && rows.length > 1 && rows.length < LOOK_AT) rows.pop();
		const widths = new Map<number, number>();
		for (const r of rows) widths.set(r.length, (widths.get(r.length) ?? 0) + 1);
		let width = 1;
		let many = 0;
		for (const [w, count] of widths) if (w > 1 && count > many) [width, many] = [w, count];
		if (width < 2) continue;
		const share = many / rows.length;
		// As even, but far more columns: a `;` or `|` that is in every row's text.
		if (share > bestShare || (share === bestShare && width >= bestWidth * 2)) {
			[best, bestShare, bestWidth] = [s, share, width];
		}
	}
	return best;
}

export interface Parsed {
	rows: string[][];
	separator: Separator;
}

/** A delimited file's rows, empty lines at the end left off. */
export function parseTable(text: string, tabs: boolean): Parsed {
	// What Excel writes and reads to say it itself.
	const said = /^sep=([;,|\t])\r?\n/i.exec(text);
	const body = said ? text.slice(said[0].length) : text;
	const separator = (said?.[1] as Separator) ?? (tabs ? '\t' : findSeparator(body));
	const rows = parseRows(body, separator);
	while (rows.length > 0 && isEmpty(rows[rows.length - 1])) rows.pop();
	return { rows, separator };
}
