// A table being looked at: its columns, and its rows in an order, some of them left out.
// The rows themselves are never moved or changed.

import {
	type DayOrder,
	type Decimal,
	type Habits,
	type Known,
	keyOf,
	type Reading,
	readingOf,
} from './values';

export interface Cells {
	/** As text, from the file's first row on. Rows can be shorter than others. */
	rows: string[][];
	/** What a workbook knows of a cell beyond its text. */
	known?: (row: number, col: number) => Known | null;
	/** How numbers are read when nothing in the table says. */
	usual: Decimal;
}

export interface Look {
	sort: { col: number; down: boolean } | null;
	filter: string;
	/** `null`: as it seems. */
	heading: boolean | null;
	/** Said by the person, for a column that can be read two ways. */
	read: Record<number, { decimal?: Decimal; order?: DayOrder }>;
}

export const AS_IT_IS: Look = { sort: null, filter: '', heading: null, read: {} };

export interface Column {
	/** From the heading; without one, a letter as in Excel. */
	name: string;
	kind: Reading['kind'];
	/** Signs in it that should fit. */
	width: number;
	decimal: Decimal;
	order: DayOrder;
	unsure: string | null;
}

/** Cells looked at to tell what a column is. */
const SAMPLE = 5000;

export const letters = (col: number): string =>
	(col >= 26 ? letters(Math.floor(col / 26) - 1) : '') + String.fromCharCode(65 + (col % 26));

const PLAIN: Habits = { decimal: null, order: null };

export class Sheet {
	readonly width: number;
	readonly headed: boolean;
	private columns = new Map<string, Column[]>();
	private lower: string[] | null = null;

	constructor(readonly cells: Cells) {
		this.width = cells.rows.reduce((w, r) => Math.max(w, r.length), 0);
		this.headed = this.seemsHeaded();
	}

	/** The first row names the columns: words over most of them. */
	private seemsHeaded(): boolean {
		const { rows, known } = this.cells;
		if (rows.length < 2) return false;
		const filled = rows[0].filter((c) => c.trim());
		if (filled.length === 0 || filled.length < this.width / 2) return false;
		return !rows[0].some((c, i) => {
			if (!c.trim()) return false;
			if (known?.(0, i)) return true;
			return readingOf([[c, null]], PLAIN, '.').kind !== 'text';
		});
	}

	private *sample(col: number, from: number): Generator<[string, Known | null]> {
		const { rows, known } = this.cells;
		const step = Math.max(1, Math.floor((rows.length - from) / SAMPLE));
		for (let r = from; r < rows.length; r += step) yield [rows[r][col] ?? '', known?.(r, col) ?? null];
	}

	columnsFor(headed: boolean): Column[] {
		const key = String(headed);
		const made = this.columns.get(key);
		if (made) return made;
		const { rows, usual } = this.cells;
		const from = headed ? 1 : 0;
		const all = Array.from({ length: this.width }, (_, col) => col);
		const read = (habits: Habits) => all.map((col) => readingOf(this.sample(col, from), habits, usual));
		// What the columns of numbers and of days say themselves is a word for the others.
		const alone = read(PLAIN);
		const one = <T>(said: (T | null)[]): T | null => {
			const all = new Set(said.filter((x) => x !== null));
			return all.size === 1 ? [...all][0] : null;
		};
		const habits: Habits = {
			decimal: one(alone.map((r) => r.says.decimal)),
			order: one(alone.map((r) => r.says.order)),
		};
		const columns = read(habits).map(({ says: _, ...reading }, col): Column => {
			const name = headed ? (rows[0][col] ?? '') : letters(col);
			let width = name.length + 2;
			for (const [text] of this.sample(col, from)) width = Math.max(width, Math.min(60, text.length));
			return { name, width, ...reading };
		});
		this.columns.set(key, columns);
		return columns;
	}

	/** The rows to show, as places in the file. */
	order(look: Look): Uint32Array {
		const headed = look.heading ?? this.headed;
		const from = headed ? 1 : 0;
		const { rows } = this.cells;
		let kept: Uint32Array;
		const words = look.filter.toLowerCase().split(/\s+/).filter(Boolean);
		if (words.length === 0) {
			kept = Uint32Array.from({ length: Math.max(0, rows.length - from) }, (_, i) => i + from);
		} else {
			this.lower ??= rows.map((r) => r.join('\n').toLowerCase());
			const list: number[] = [];
			for (let r = from; r < rows.length; r++) {
				const text = this.lower[r];
				if (words.every((w) => text.includes(w))) list.push(r);
			}
			kept = Uint32Array.from(list);
		}
		const { sort } = look;
		if (!sort || sort.col >= this.width) return kept;
		return this.sorted(kept, sort, { ...this.columnsFor(headed)[sort.col], ...look.read[sort.col] });
	}

	/** Numbers and days by what they are, then words; cells with nothing in them last,
	 *  whichever way round. Equal ones stay as they are in the file. */
	private sorted(kept: Uint32Array, { col, down }: { col: number; down: boolean }, as: Column) {
		const { rows, known } = this.cells;
		const turn = down ? -1 : 1;
		const valued: { row: number; n: number }[] = [];
		const worded = new Map<string, number[]>();
		const empty: number[] = [];
		for (const row of kept) {
			const text = (rows[row][col] ?? '').trim();
			if (!text) {
				empty.push(row);
				continue;
			}
			const n = as.kind === 'text' ? null : (known?.(row, col)?.n ?? keyOf(text, as));
			if (n !== null) valued.push({ row, n });
			else {
				const same = worded.get(text);
				if (same) same.push(row);
				else worded.set(text, [row]);
			}
		}
		valued.sort((a, b) => (a.n - b.n) * turn || a.row - b.row);
		const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
		const groups = [...worded].sort(([a, x], [b, y]) => collator.compare(a, b) * turn || x[0] - y[0]);
		const out = new Uint32Array(kept.length);
		let i = 0;
		for (const v of valued) out[i++] = v.row;
		for (const [, same] of groups) for (const row of same) out[i++] = row;
		for (const row of empty) out[i++] = row;
		return out;
	}

	/** The row that has line `line` of the file. */
	rowOfLine(line: number): number {
		const { rows } = this.cells;
		let at = 1;
		for (let r = 0; r < rows.length; r++) {
			for (const c of rows[r]) for (let i = c.indexOf('\n'); i !== -1; i = c.indexOf('\n', i + 1)) at++;
			if (at >= line) return r;
			at++;
		}
		return Math.max(0, rows.length - 1);
	}
}
