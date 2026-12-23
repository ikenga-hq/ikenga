// Putting text typed on the page into the page's file.
//
// Only the edited element's own text is replaced, so the rest of the file stays
// as it was written. That is checked, not assumed: the new file, read as a
// page, must be the page the edit makes. When no place passes that check (a
// page whose tags don't nest, say), the whole page is written out as the parser
// reads it, which keeps the content and may change spacing.

export interface UnplacedEdit {
	/** One for each time an element is picked. */
	id: string;
	/** What the person typed, as HTML. */
	html: string;
	why: 'missing' | 'different';
}

export interface PlacedEdit {
	source: string;
	/** What the file's element holds now, as the page would say it. */
	html: string;
	/** Where in the text before the edit it went; null when all was written. */
	at: { start: number; end: number } | null;
}

const parse = (source: string) => new DOMParser().parseFromString(source, 'text/html');
const splice = (source: string, at: { start: number; end: number }, html: string) =>
	source.slice(0, at.start) + html + source.slice(at.end);

/** Put `html` in the element at `selector`, if it still holds `from`. */
export function placeTextEdit(
	source: string,
	selector: string,
	from: string,
	html: string
): PlacedEdit | { why: UnplacedEdit['why'] } {
	const doc = parse(source);
	const target = doc.querySelector(selector);
	if (!target) return { why: 'missing' };
	if (target.innerHTML !== from) return { why: 'different' };
	const nth = [...doc.getElementsByTagName(target.localName)].indexOf(target);
	target.innerHTML = html;
	const wanted = doc.documentElement.outerHTML;

	const at = contentOf(source, target.localName, nth);
	if (at) {
		const next = splice(source, at, html);
		if (parse(next).documentElement.outerHTML === wanted) {
			return { source: next, html: target.innerHTML, at };
		}
	}
	// DOMParser drops the doctype from outerHTML.
	const doctype = source.match(/<!doctype[^>]*>/i)?.[0] ?? '<!DOCTYPE html>';
	return { source: `${doctype}\n${wanted}\n`, html: target.innerHTML, at: null };
}

/** The same edit, typed on: `before` is the text without it. Text with no tags
 *  in it can only be text where text was, so it needs no second check. */
export function continueEdit(before: string, at: PlacedEdit['at'], html: string): string | null {
	return at && !html.includes('<') ? splice(before, at, html) : null;
}

const NOT_TAGS = /<!--[\s\S]*?-->|<(script|style|textarea|title|template)\b[\s\S]*?<\/\1\s*>/gi;

/** Between the tags of the `nth` <tag> in the source, as far as a search can
 *  tell; the caller checks. */
function contentOf(source: string, tag: string, nth: number) {
	if (nth < 0) return null;
	// Same length, so positions hold.
	const text = source.replace(NOT_TAGS, (m) => ' '.repeat(m.length));
	const tags = new RegExp(`<(/?)${tag}(?=[\\s/>])(?:"[^"]*"|'[^']*'|[^'">])*>`, 'gi');
	let seen = -1;
	let start = -1;
	let depth = 0;
	for (let m = tags.exec(text); m; m = tags.exec(text)) {
		if (start < 0) {
			if (!m[1] && ++seen === nth) start = m.index + m[0].length;
		} else if (!m[1]) depth++;
		else if (depth-- === 0) return { start, end: m.index };
	}
	return null;
}
