// What a column's cells are, for putting them in order: numbers as people write them
// (1,234.56 and 1.234,56), days, or words. Much that has only digits and signs in it is
// a name (a version, an address, a phone number): when in doubt, words.

/** Which sign is before the cents. */
export type Decimal = '.' | ',';
/** What stands first in 03/04/2026. */
export type DayOrder = 'day' | 'month';

// An older system's browser doesn't know them all.
const CURRENCIES = new Set(
	'supportedValuesOf' in Intl ? Intl.supportedValuesOf('currency') : ['EUR', 'GBP', 'NGN', 'USD']
);
/** Longer ones are names (a barcode, an account): as numbers they'd lose their end. */
const MOST_DIGITS = 15;
/** Digits after a `+`: from here on it is a phone number. */
const PHONE = /^\+\d{7,}$/;
/** 1 234 567: a narrow or a wide space, or an apostrophe. */
const SPACED = /^[1-9]\d{0,2}(?:([\s'’])\d{3})(?:\1\d{3})*(?![\d\s'’])/;

interface Bare {
	sign: 1 | -1;
	digits: string;
	power: number;
}

/** A number without what stands around it: `€ 1.234,50`, `(12.00)`, `12-`, `45 %`. */
function bareNumber(cell: string): Bare | null {
	let s = cell.trim();
	if (s.length > 40 || !/\d/.test(s)) return null;
	let sign: 1 | -1 = 1;
	const turn = () => {
		sign = sign === 1 ? -1 : 1;
		return '';
	};
	if (/^\(.*\)$/.test(s)) {
		turn();
		s = s.slice(1, -1).trim();
	}
	s = s.replace(/^[-−]\s*/, turn);
	const code = /^([A-Z]{3})\s+|\s+([A-Z]{3})$/.exec(s);
	if (code && CURRENCIES.has(code[1] ?? code[2])) s = s.replace(code[0], '');
	else s = s.replace(/^[€$£¥₦₹]\s*|\s*[€$£¥₦₹%]$/, '');
	s = s.replace(/^[-−]\s*|(?<=\d)[-−]$/, turn);
	if (PHONE.test(s)) return null;
	s = s.replace(/^\+/, '');
	if (SPACED.test(s)) s = s.replace(/[\s'’]/g, '');
	const m = /^(\d[\d.,]*|[.,]\d+)(?:e([+-]?\d{1,3}))?$/i.exec(s);
	if (!m) return null;
	if (/^\d+$/.test(m[1]) && m[1].replace(/^0+/, '').length > MOST_DIGITS) return null;
	return { sign, digits: m[1], power: Number(m[2] ?? 0) };
}

const GROUPED = { '.': /^[1-9]\d{0,2}(?:\.\d{3})+$/, ',': /^[1-9]\d{0,2}(?:,\d{3})+$/ };

export function numberOf(cell: string, decimal: Decimal): number | null {
	const bare = bareNumber(cell);
	if (!bare) return null;
	const group = decimal === '.' ? ',' : '.';
	const [whole, ...parts] = bare.digits.split(decimal);
	if (parts.length > 1 || parts[0]?.includes(group)) return null;
	if (whole.includes(group) && !GROUPED[group].test(whole)) return null;
	const n = Number(`${whole.split(group).join('') || '0'}.${parts[0] || '0'}e${bare.power}`);
	return Number.isFinite(n) ? bare.sign * n : null;
}

/** What one number says about the decimal sign: `null`, nothing, or it is no number;
 *  `'?'`, it could be either (`1.234`). */
export function decimalOf(cell: string): Decimal | '?' | null {
	const [point, comma] = [numberOf(cell, '.'), numberOf(cell, ',')];
	if (point === comma) return null;
	if (point === null) return ',';
	return comma === null ? '.' : '?';
}

/** Digits that begin with a nought: a postcode, a barcode. */
const NAMED = /^0\d+$/;

const DAY =
	/^(\d{1,4})([./-])(\d{1,2})\2(\d{1,4})(?:(?:,?\s+|T)(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?(?:\s?([AP])M)?(?:\s?(?:Z|UTC|GMT|([+-])(\d{2}):?(\d{2})))?)?$/i;

export function dayOf(cell: string, order: DayOrder): number | null {
	if (cell.length > 48) return null;
	const m = DAY.exec(cell.trim());
	if (!m) return null;
	const [, a, sign, b, c] = m;
	let y = Number(a.length === 4 ? a : c);
	let month = Number(b);
	let day = Number(c);
	if (a.length === 4) {
		if (c.length > 2) return null;
	} else {
		if (a.length > 2) return null;
		// 1.2.26 is a version as easily as a day; 01.02.26 and 1/2/26 are days.
		if (c.length === 2 && (sign === '/' || (a.length === 2 && b.length === 2))) y += y < 70 ? 2000 : 1900;
		else if (c.length !== 4) return null;
		[day, month] = order === 'day' ? [Number(a), Number(b)] : [Number(b), Number(a)];
	}
	if (y < 1000 || y > 2999) return null;
	const at = new Date(Date.UTC(y, month - 1, day));
	// The 31st of February is none.
	if (at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) return null;
	let hour = Number(m[5] ?? 0);
	if (m[8]) hour = (hour % 12) + (m[8].toUpperCase() === 'P' ? 12 : 0);
	const away = (Number(m[10] ?? 0) * 60 + Number(m[11] ?? 0)) * (m[9] === '-' ? -1 : 1);
	return at.getTime() + ((hour * 60 + Number(m[6] ?? 0) - away) * 60 + Number(m[7] ?? 0)) * 1000;
}

export function dayOrderOf(cell: string): DayOrder | '?' | null {
	const [day, month] = [dayOf(cell, 'day'), dayOf(cell, 'month')];
	if (day === month) return null;
	if (day === null) return 'month';
	return month === null || /^\d+\./.test(cell.trim()) ? 'day' : '?';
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

/** With what its own cells say, for the other columns. */
export interface FullReading extends Reading {
	says: Habits;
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
const isNumber = (cell: string) => numberOf(cell, '.') !== null || numberOf(cell, ',') !== null;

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
): FullReading {
	const decimal = new Votes<Decimal>();
	const order = new Votes<DayOrder>();
	let filled = 0;
	let most = MOST;
	let numbers = 0;
	let days = 0;
	let named = false;
	let signed = false;
	for (const [cell, known] of cells) {
		if (!cell.trim()) continue;
		filled++;
		if (known) {
			most = MOST_KNOWN;
			if (known.day) days++;
			else numbers++;
		} else if (isDay(cell)) {
			days++;
			order.hear(dayOrderOf(cell), cell);
		} else if (isNumber(cell)) {
			numbers++;
			if (NAMED.test(cell.trim())) named = true;
			else if (/\D/.test(cell.trim())) signed = true;
			decimal.hear(decimalOf(cell), cell);
		}
	}
	const says: Habits = { decimal: null, order: null };
	const reading: FullReading = { kind: 'text', decimal: usual, order: 'day', unsure: null, says };
	if (filled === 0) return reading;
	if (days / filled >= most) {
		reading.kind = 'day';
		says.order = order.one;
		const settled = order.one ?? (order.none ? habits.order : null);
		if (settled) reading.order = settled;
		else reading.unsure = order.doubt;
	} else if (numbers / filled >= most && (!named || signed || most === MOST_KNOWN)) {
		reading.kind = 'number';
		says.decimal = decimal.one;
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
