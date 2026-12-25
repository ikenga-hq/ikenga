// Finds words through a whole PDF, a page at a time, so the window stays free and it
// can be stopped between any two pages.

/** One piece of text on a page, as pdf.js gives it. */
export interface Piece {
	str: string;
	hasEOL: boolean;
	/** Where it stands: the last two are left and bottom, in the page's own measure. */
	transform: number[];
}

/** A part of a piece. */
export interface Part {
	/** Its place among all the pieces of the page. */
	item: number;
	from: number;
	to: number;
}

export interface Match {
	page: number;
	parts: Part[];
	x: number;
	y: number;
}

export interface PageText {
	pieces: (Piece | null)[];
	folded: string;
}

const MARKS = /\p{M}/gu;
/** Without case, accents and soft hyphens; `Ü`, `ü` and `u` are found by each other. */
function foldSign(sign: string): string {
	const c = sign.charCodeAt(0);
	if (c < 0x80) return c <= 0x20 ? ' ' : sign.toLowerCase();
	if (c === 0xad) return '';
	if (/\s/.test(sign)) return ' ';
	return sign.normalize('NFKD').replace(MARKS, '').toLowerCase();
}

/** Walks the text as it is read: runs of space are one, a line's end is a space, and a
 *  word broken over two lines is whole again. */
function walk(
	pieces: (Piece | null)[],
	add: (sign: string, item: number, from: number, to: number) => void,
	drop: () => void
) {
	let last = ' ';
	let before = '';
	let broken = false;
	const put = (sign: string, item: number, from: number, to: number) => {
		if (sign === ' ' && last === ' ') return;
		before = last;
		last = sign;
		add(sign, item, from, to);
	};
	pieces.forEach((p, item) => {
		if (!p) return;
		let at = 0;
		for (const sign of p.str) {
			const end = at + sign.length;
			const folded = foldSign(sign);
			if (broken && folded !== '' && folded !== ' ') {
				broken = false;
				if (/\p{Ll}/u.test(sign)) drop();
				else put(' ', -1, 0, 0);
			}
			if (!broken) for (const f of folded) put(f, item, at, end);
			at = end;
		}
		if (!p.hasEOL || broken) return;
		if ((last === '-' || last === '‐') && /\p{L}/u.test(before)) broken = true;
		else put(' ', -1, 0, 0);
	});
}

export function readPage(items: readonly object[]): PageText {
	const pieces = items.map((i) => {
		if (!('str' in i)) return null;
		const { str, hasEOL, transform } = i as Piece;
		return { str, hasEOL, transform };
	});
	const signs: string[] = [];
	walk(
		pieces,
		(sign) => signs.push(sign),
		() => signs.pop()
	);
	return { pieces, folded: signs.join('') };
}

/** `null` when there is nothing to look for. */
export function lookFor(words: string): RegExp | null {
	const folded = Array.from(words.trim(), foldSign).join('').replace(/ +/g, ' ');
	if (!folded) return null;
	const safe = folded.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	// A hyphen inside a word may have been one that only broke the line.
	return new RegExp(safe.replace(/(?<=\p{L})[-‐](?=\p{L})/gu, '[-‐]?'), 'gu');
}

export function matchesOn(page: number, text: PageText, find: RegExp): Match[] {
	const found = [...text.folded.matchAll(find)];
	if (found.length === 0) return [];
	const places: Part[] = [];
	walk(
		text.pieces,
		(sign, item, from, to) => {
			// One place for each unit of the string.
			for (let i = 0; i < sign.length; i++) places.push({ item, from, to });
		},
		() => places.pop()
	);
	return found.map((m) => {
		const parts: Part[] = [];
		for (const p of places.slice(m.index, m.index + m[0].length)) {
			if (p.item === -1) continue;
			const last = parts[parts.length - 1];
			if (last?.item === p.item) last.to = p.to;
			else parts.push({ ...p });
		}
		const [, , , , x = 0, y = 0] = text.pieces[parts[0]?.item]?.transform ?? [];
		return { page, parts, x, y };
	});
}

/** Enough to go through, and no more to keep. */
export const MOST = 10_000;

export interface Progress {
	matches: Match[];
	/** Pages looked at. */
	pages: number;
	done: boolean;
	/** Some page had text at all: a scan has none. */
	text: boolean;
}

/** Says how far it is now and then, and at the end. */
export async function findAll(
	pages: number,
	textOf: (page: number) => Promise<PageText>,
	find: RegExp,
	say: (p: Progress) => void,
	signal: AbortSignal
): Promise<void> {
	const matches: Match[] = [];
	let text = false;
	let said = performance.now();
	let rested = said;
	let first = true;
	for (let page = 1; page <= pages; page++) {
		// A page that can't be read has nothing to find; the others still have.
		const t = await textOf(page).catch(() => null);
		if (signal.aborted) return;
		if (t) {
			text ||= t.folded.trim() !== '';
			for (const m of matchesOn(page, t, find)) if (matches.length < MOST) matches.push(m);
		}
		const now = performance.now();
		const done = page === pages || matches.length >= MOST;
		if (done || now - said > 150 || (first && matches.length > 0)) {
			said = now;
			first &&= matches.length === 0;
			say({ matches: [...matches], pages: page, done, text });
		}
		if (done) return;
		if (now - rested > 12) {
			await new Promise((go) => setTimeout(go));
			rested = performance.now();
			if (signal.aborted) return;
		}
	}
	say({ matches, pages, done: true, text });
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ENTITIES[c]);

/** A piece with parts of it marked, as HTML: the text itself is only ever text. */
export function markParts(
	text: string,
	parts: { from: number; to: number; now: boolean }[]
): string {
	let out = '';
	let at = 0;
	for (const p of parts) {
		if (p.from < at) continue;
		out += escapeHtml(text.slice(at, p.from));
		out += `<mark${p.now ? ' data-now=""' : ''}>${escapeHtml(text.slice(p.from, p.to))}</mark>`;
		at = p.to;
	}
	return out + escapeHtml(text.slice(at));
}
