// What a column's cells are, for putting them in order: numbers as people write them
// (1,234.56 and 1.234,56), days, or words.

/** Which sign is before the cents. */
export type Decimal = '.' | ',';
/** What stands first in 03/04/2026. */
export type DayOrder = 'day' | 'month';

/** A number without what stands around it: `€ 1.234,50`, `(12.00)`, `12-`, `45 %`. */
const AROUND = /^(?:[A-Z]{3}\s+|[€$£¥₦₹]\s*)|(?:\s*[€$£¥₦₹%]|\s+[A-Z]{3})$/g;
/** Longer ones are names (a barcode, an account): as numbers they'd lose their end. */
const MOST_DIGITS = 15;

interface Bare {
	sign: 1 | -1;
	digits: string;
}

function bareNumber(cell: string): Bare | null {
	let s = cell.trim();
	let sign: 1 | -1 = 1;
	if (/^\(.*\)$/.test(s)) {
		sign = -1;
		s = s.slice(1, -1);
	}
	s = s.replace(/^[-−]\s*/, () => {
		sign = sign === 1 ? -1 : 1;
		return '';
	});
	s = s.replace(AROUND, '').trim();
	s = s.replace(/^[-−]\s*|(?<=\d)[-−]$/, () => {
		sign = sign === 1 ? -1 : 1;
		return '';
	});
	// Between thousands: a space of any width, or an apostrophe.
	s = s.replace(/^\+/, '').replace(/(?<=\d)[\s'’](?=\d{3}(?!\d))/g, '');
	if (/^\d+$/.test(s) && s.replace(/^0+/, '').length > MOST_DIGITS) return null;
	return /^\d[\d.,]*(?:e[+-]?\d+)?$/i.test(s) || /^[.,]\d+$/.test(s) ? { sign, digits: s } : null;
}

/** What one number says about the decimal sign: `null`, nothing; `'?'`, it could be
 *  either (`1.234`). */
export function decimalOf(cell: string): Decimal | '?' | null {
	const digits = bareNumber(cell)?.digits;
	if (!digits) return null;
	const dots = digits.split('.').length - 1;
	const commas = digits.split(',').length - 1;
	if (dots === 0 && commas === 0) return null;
	if (dots > 0 && commas > 0) return digits.lastIndexOf('.') > digits.lastIndexOf(',') ? '.' : ',';
	const sign = dots > 0 ? '.' : ',';
	if (dots + commas > 1) return sign === '.' ? ',' : '.';
	const [before, after] = digits.split(sign);
	return after.length === 3 && /^[1-9]\d{0,2}$/.test(before) ? '?' : sign;
}

export function numberOf(cell: string, decimal: Decimal): number | null {
	const bare = bareNumber(cell);
	if (!bare) return null;
	const group = decimal === '.' ? ',' : '.';
	const [mantissa, power = '0'] = bare.digits.toLowerCase().split('e');
	const [whole, ...parts] = mantissa.split(decimal);
	if (parts.length > 1 || parts[0]?.includes(group)) return null;
	if (whole.includes(group) && !new RegExp(`^\\d{1,3}(?:\\${group}\\d{3})+$`).test(whole)) return null;
	const n = Number(`${whole.split(group).join('') || '0'}.${parts[0] || '0'}e${power}`);
	return Number.isFinite(n) ? bare.sign * n : null;
}

const DAY = /^(\d{1,4})([./-])(\d{1,2})\2(\d{1,4})(?:[ T,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/;

export function dayOrderOf(cell: string): DayOrder | '?' | null {
	const m = DAY.exec(cell.trim());
	if (!m || m[1].length > 2) return null;
	const [a, b] = [Number(m[1]), Number(m[3])];
	if (a > 12 && b <= 12) return 'day';
	if (b > 12 && a <= 12) return 'month';
	if (m[2] === '.') return 'day';
	return a === b ? null : '?';
}

export function dayOf(cell: string, order: DayOrder): number | null {
	const m = DAY.exec(cell.trim());
	if (!m) return null;
	const [a, b, c] = [Number(m[1]), Number(m[3]), Number(m[4])];
	const [y, month, day] =
		m[1].length === 4
			? [a, b, c]
			: [m[4].length === 2 ? (c < 70 ? 2000 + c : 1900 + c) : c, order === 'day' ? b : a, order === 'day' ? a : b];
	// One year in it, of two or four signs.
	const year = m[1].length === 4 ? m[1] : m[4];
	if (m[1].length === 3 || (year.length !== 4 && year.length !== 2)) return null;
	if (m[1].length === 4 && m[4].length > 2) return null;
	if (month < 1 || month > 12 || day < 1 || day > 31) return null;
	return Date.UTC(y, month - 1, day, Number(m[5] ?? 0), Number(m[6] ?? 0), Number(m[7] ?? 0));
}

/** How a column is put in order. */
export interface Reading {
	kind: 'number' | 'day' | 'text';
	/** For the cells that don't say themselves. */
	decimal: Decimal;
	order: DayOrder;
	/** A cell that could be read two ways, when nothing in the table settles it. */
	unsure: string | null;
}

/** Most of its cells must be one: an "n/a" among numbers doesn't make them words. */
const MOST = 0.8;
/** Where a workbook says so itself: there is often a title over a short column. */
const MOST_KNOWN = 0.5;

/** What cells say, and one that doesn't. */
class Votes<T extends string> {
	private said = new Set<T>();
	doubt: string | null = null;
	hear(vote: T | '?' | null, cell: string) {
		if (vote === '?') this.doubt ??= cell.trim();
		else if (vote !== null) this.said.add(vote);
	}
	/** `null`: nobody knows, or they disagree. */
	get one(): T | null {
		return this.said.size === 1 ? [...this.said][0] : null;
	}
	get none() {
		return this.said.size === 0;
	}
}

/** What the whole table says, for a column that says nothing itself. */
export interface Habits {
	decimal: Decimal | null;
	order: DayOrder | null;
}

const isDay = (cell: string) => dayOf(cell, 'day') !== null || dayOf(cell, 'month') !== null;

export function habitsOf(cells: Iterable<string>): Habits {
	const decimal = new Votes<Decimal>();
	const order = new Votes<DayOrder>();
	for (const cell of cells) {
		if (cell.length > 40 || !/\d/.test(cell)) continue;
		if (isDay(cell)) order.hear(dayOrderOf(cell), cell);
		else decimal.hear(decimalOf(cell), cell);
	}
	return { decimal: decimal.one, order: order.one };
}

/** A cell a workbook knows the value of. */
export interface Known {
	n: number;
	day: boolean;
}

/** `usual`: how a number is read when nothing says. */
export function readingOf(
	cells: Iterable<[text: string, known: Known | null]>,
	habits: Habits,
	usual: Decimal
): Reading {
	const decimal = new Votes<Decimal>();
	const order = new Votes<DayOrder>();
	let filled = 0;
	let most = MOST;
	let numbers = 0;
	let days = 0;
	for (const [cell, known] of cells) {
		if (!cell.trim()) continue;
		filled++;
		if (known) {
			most = MOST_KNOWN;
			if (known.day) days++;
			else numbers++;
		} else if (cell.length > 40 || !/\d/.test(cell)) continue;
		else if (isDay(cell)) {
			days++;
			order.hear(dayOrderOf(cell), cell);
		} else if (bareNumber(cell)) {
			numbers++;
			decimal.hear(decimalOf(cell), cell);
		}
	}
	const reading: Reading = { kind: 'text', decimal: usual, order: 'day', unsure: null };
	if (filled === 0) return reading;
	if (days / filled >= most) {
		reading.kind = 'day';
		const settled = order.one ?? (order.none ? habits.order : null);
		if (settled) reading.order = settled;
		else reading.unsure = order.doubt;
	} else if (numbers / filled >= most) {
		reading.kind = 'number';
		const settled = decimal.one ?? (decimal.none ? habits.decimal : null);
		if (settled) reading.decimal = settled;
		else reading.unsure = decimal.doubt;
	}
	return reading;
}

/** Its place in the column's order; `null` when it is something else. */
export function keyOf(cell: string, r: Pick<Reading, 'kind' | 'decimal' | 'order'>): number | null {
	if (r.kind === 'day') {
		const says = dayOrderOf(cell);
		return dayOf(cell, says === null || says === '?' ? r.order : says);
	}
	const says = decimalOf(cell);
	return numberOf(cell, says === null || says === '?' ? r.decimal : says);
}
