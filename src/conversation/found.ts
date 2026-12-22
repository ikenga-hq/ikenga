// Marking what was looked for in a message that is on screen. What counts as
// a match is decided by the server (`session_host/find.rs`); this follows the
// same rules, over the text as it is drawn.

const ACCENT = /[\u0300-\u036f]/g;

/** `text` for comparing, and which character of it each one came from. */
function fold(text: string, accents: boolean): { folded: string; from: number[] } {
	let folded = '';
	const from: number[] = [];
	let at = 0;
	for (const c of text) {
		let f = c.normalize('NFD').toLowerCase().replace(/ς/g, 'σ');
		if (!accents) f = f.replace(ACCENT, '');
		folded += f;
		for (let i = 0; i < f.length; i++) from.push(at);
		at += c.length;
	}
	from.push(text.length);
	return { folded, from };
}

/** Where the words of `query` are in `text`, in order. */
export function hitsIn(
	text: string,
	query: string
): { start: number; end: number; word: number }[] {
	const typed = query.normalize('NFD');
	const accents = /[\u0300-\u036f]/.test(typed);
	const words = fold(query, accents).folded.split(/\s+/).filter(Boolean);
	const { folded, from } = fold(text, accents);
	const hits = words.flatMap((w, word) => {
		const out: { start: number; end: number; word: number }[] = [];
		for (
			let i = folded.indexOf(w);
			i >= 0 && out.length < 500;
			i = folded.indexOf(w, i + w.length)
		) {
			out.push({ start: from[i], end: from[i + w.length], word });
		}
		return out;
	});
	return hits.sort((a, b) => a.start - b.start);
}

/** The hit to look at: where the most different words are close together. */
export function bestOf(hits: readonly { start: number; word: number }[]): number {
	let best = 0;
	let most = 0;
	hits.forEach((hit, i) => {
		const near = new Set<number>();
		for (let j = i; j < hits.length && hits[j].start - hit.start <= 120; j++)
			near.add(hits[j].word);
		if (near.size > most) {
			most = near.size;
			best = i;
		}
	});
	return best;
}

const NAME = 'tl-found';

/** Mark `query` in `row` and give the row the focus. Returns where the best
 *  match is, or `null` when the words aren't in what is drawn. */
export function markFound(row: HTMLElement, query: string): Range | null {
	const nodes: { node: Text; at: number }[] = [];
	let text = '';
	const walk = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
	for (let n = walk.nextNode(); n; n = walk.nextNode()) {
		nodes.push({ node: n as Text, at: text.length });
		text += (n as Text).data;
	}
	const placeOf = (at: number) => {
		const i = nodes.findLastIndex((n) => n.at <= at);
		return [nodes[i].node, at - nodes[i].at] as const;
	};
	const hits = hitsIn(text, query);
	const ranges = hits.map(({ start, end }) => {
		const range = document.createRange();
		range.setStart(...placeOf(start));
		// Within the piece of text its last character is in.
		const [node, at] = placeOf(end - 1);
		range.setEnd(node, at + 1);
		return range;
	});
	// Older webviews only show which message it is.
	if (typeof Highlight !== 'undefined' && CSS.highlights) {
		CSS.highlights.set(NAME, new Highlight(...ranges));
	}
	row.dataset.found = '';
	const focused = row.hasAttribute('tabindex');
	if (!focused) row.tabIndex = -1;
	row.addEventListener(
		'blur',
		() => {
			delete row.dataset.found;
			if (!focused) row.removeAttribute('tabindex');
		},
		{ once: true }
	);
	row.focus({ preventScroll: true });
	return ranges[bestOf(hits)] ?? null;
}
