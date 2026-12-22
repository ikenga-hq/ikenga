// What is different between two versions of a page, in words: which texts were
// changed, added, taken out or moved, and whether anything else differs. It
// reads the files, so what a script draws is not in it.

import { diffArrays } from 'diff';

export interface Difference {
	/** "Heading", "Table cell". */
	part: string;
	/** The heading it is under, when there is one. */
	under: string | null;
	left: string | null;
	right: string | null;
	kind: 'changed' | 'left' | 'right' | 'moved';
}

export interface Differences {
	texts: Difference[];
	/** Not texts: "Styles", "Scripts", "Pictures". */
	also: string[];
}

interface Piece {
	tag: string;
	text: string;
	under: string | null;
}

const PARTS: Record<string, string> = {
	title: 'Page title',
	p: 'Paragraph',
	li: 'List item',
	td: 'Table cell',
	th: 'Table heading',
	a: 'Link',
	button: 'Button',
	label: 'Label',
	figcaption: 'Caption',
	blockquote: 'Quote',
};
const partOf = (tag: string) => (/^h[1-6]$/.test(tag) ? 'Heading' : (PARTS[tag] ?? 'Text'));

const UNSEEN = 'script,style,template,noscript,svg style';
/** These carry on the text they are in: “9 <b>missing</b>” is one text. */
const INLINE = new Set(
	'a,abbr,b,bdi,cite,code,del,em,i,ins,kbd,mark,q,s,small,span,strong,sub,sup,time,u,var'.split(',')
);

const tidy = (s: string | null) => (s ?? '').replace(/\s+/g, ' ').trim();

/** The page's texts, in order. */
function piecesOf(doc: Document): Piece[] {
	const out: Piece[] = [];
	let under: string | null = null;
	const add = (tag: string, raw: string) => {
		const text = tidy(raw);
		if (!text) return;
		const heading = /^h[1-6]$/.test(tag);
		out.push({ tag, text, under: heading ? null : under });
		if (heading) under = text;
	};
	const walk = (el: Element) => {
		const tag = el.localName;
		// Whole, when nothing in it stands on its own.
		if (
			![...el.querySelectorAll('*')].some((c) => !INLINE.has(c.localName) && c.localName !== 'br')
		) {
			add(tag, el.textContent ?? '');
			return;
		}
		let loose = '';
		for (const n of el.childNodes) {
			if (n.nodeType === Node.TEXT_NODE) loose += n.textContent ?? '';
			else if (n.nodeType === Node.ELEMENT_NODE) {
				const child = n as Element;
				const inline =
					INLINE.has(child.localName) &&
					![...child.querySelectorAll('*')].some((c) => !INLINE.has(c.localName));
				if (inline && tidy(loose)) {
					loose += child.textContent ?? '';
					continue;
				}
				add(tag, loose);
				loose = '';
				walk(child);
			}
		}
		add(tag, loose);
	};
	if (doc.title) add('title', doc.title);
	if (doc.body) walk(doc.body);
	return out;
}

const all = (doc: Document, selector: string, of: (el: Element) => string) =>
	[...doc.querySelectorAll(selector)].map(of).join('\n');

export function differencesOf(leftHtml: string, rightHtml: string): Differences {
	if (leftHtml === rightHtml) return { texts: [], also: [] };
	const read = (html: string) => {
		const doc = new DOMParser().parseFromString(html, 'text/html');
		const own = (el: Element) => tidy(el.textContent);
		const styles =
			all(doc, 'style', own) +
			all(doc, 'link[rel~=stylesheet]', (e) => e.getAttribute('href') ?? '') +
			all(doc, '[style],[class]', (e) => `${e.getAttribute('style')} ${e.getAttribute('class')}`);
		const scripts = all(doc, 'script', (e) => `${e.getAttribute('src')} ${own(e)}`);
		const pictures =
			all(doc, 'img,source,video', (e) => `${e.getAttribute('src')}`) +
			all(doc, 'svg', (e) => e.outerHTML);
		for (const el of doc.querySelectorAll(UNSEEN)) el.remove();
		return {
			pieces: piecesOf(doc),
			styles,
			scripts,
			pictures,
			rest: doc.documentElement.outerHTML,
		};
	};
	const [l, r] = [read(leftHtml), read(rightHtml)];

	const key = (p: Piece) => `${p.tag}\u0000${p.text}`;
	const same = (a: Piece, b: Piece) => key(a) === key(b);
	const texts: Difference[] = [];
	const describe = (kind: Difference['kind'], a: Piece | null, b: Piece | null): Difference => {
		const p = (b ?? a) as Piece;
		return {
			part: partOf(p.tag),
			under: p.under,
			left: a?.text ?? null,
			right: b?.text ?? null,
			kind,
		};
	};

	const gone: Piece[] = [];
	const flush = (come: Piece[]) => {
		// What went and what came in one place, in order: the same part, changed.
		while (gone.length > 0 || come.length > 0) {
			const [a, b] = [gone[0], come[0]];
			if (a && b && a.tag === b.tag) texts.push(describe('changed', gone.shift()!, come.shift()!));
			else if (a && (!b || !come.some((c) => c.tag === a.tag)))
				texts.push(describe('left', gone.shift()!, null));
			else texts.push(describe('right', null, come.shift()!));
		}
	};
	// One text that left one place and is in another has moved. Only if there is
	// no doubt which: the same words twice could be anything.
	const count = (ps: Piece[]) => {
		const n = new Map<string, number>();
		for (const p of ps) n.set(key(p), (n.get(key(p)) ?? 0) + 1);
		return n;
	};
	const parts = diffArrays(l.pieces, r.pieces, { comparator: same });
	const [out, into] = [
		count(parts.filter((p) => p.removed).flatMap((p) => p.value)),
		count(parts.filter((p) => p.added).flatMap((p) => p.value)),
	];
	const [inLeft, inRight] = [count(l.pieces), count(r.pieces)];
	const moved = (p: Piece) =>
		out.get(key(p)) === 1 &&
		into.get(key(p)) === 1 &&
		inLeft.get(key(p)) === 1 &&
		inRight.get(key(p)) === 1;

	for (const part of parts) {
		const stays = part.value.filter((p) => !moved(p));
		if (part.removed) gone.push(...stays);
		else if (part.added) {
			flush([...stays]);
			for (const p of part.value) if (moved(p)) texts.push(describe('moved', p, p));
		} else flush([]);
	}
	flush([]);

	const also = [
		l.styles !== r.styles && 'Styles',
		l.scripts !== r.scripts && 'Scripts',
		l.pictures !== r.pictures && 'Pictures',
	].filter((x): x is string => Boolean(x));
	if (texts.length === 0 && also.length === 0 && l.rest !== r.rest) also.push('Markup');
	return { texts, also };
}
