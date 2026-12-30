// What is wrong with a JSON file, in words, and on which line. The browsers' own words
// differ, are meant for programmers, and only some of them say where.

export interface JsonProblem {
	/** "line 5 needs a comma at its end": goes on after "Not saved: ". */
	says: string;
	line: number;
	col: number;
}

export interface JsonRules {
	/** Comments, and a comma after the last one: many a settings file has them. */
	relaxed?: boolean;
	/** The line `text` begins at. */
	firstLine?: number;
}

interface Open {
	sign: '{' | '[';
	at: number;
}

const SPACE = new Set([' ', '\t', '\n', '\r']);
const WORDS = ['true', 'false', 'null'];
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const WORD = /[^\s,:{}[\]"'/]+/y;
const CLOSER = { '{': '}', '[': ']' } as const;

const cut = (s: string) => (s.length > 40 ? `${s.slice(0, 40)}…` : s);

/** The first thing wrong with `text`, or `null` when it is JSON. */
export function jsonProblem(text: string, { relaxed = false, firstLine = 1 }: JsonRules = {}): JsonProblem | null {
	let i = 0;
	const open: Open[] = [];
	/** Where the last value or name ended. */
	let ended = 0;

	const lineOf = (at: number) => {
		let line = firstLine;
		for (let n = text.indexOf('\n'); n !== -1 && n < at; n = text.indexOf('\n', n + 1)) line++;
		return line;
	};
	const wrong = (at: number, words: string): JsonProblem => ({
		says: `line ${lineOf(at)} ${words}`,
		line: lineOf(at),
		col: at - (text.lastIndexOf('\n', at - 1) + 1) + 1,
	});

	/** Over spaces, and comments where they are allowed. */
	const skip = (): JsonProblem | null => {
		for (;;) {
			while (SPACE.has(text[i])) i++;
			const two = text.slice(i, i + 2);
			if (two !== '//' && two !== '/*' && text[i] !== '#') return null;
			if (!relaxed || text[i] === '#') return wrong(i, 'has a comment, and JSON can’t have any');
			const end = two === '//' ? text.indexOf('\n', i) : text.indexOf('*/', i + 2);
			if (two === '/*' && end === -1) return wrong(i, 'begins a comment that never ends');
			i = end === -1 ? text.length : end + (two === '//' ? 0 : 2);
		}
	};

	const string = (): JsonProblem | null => {
		const start = i++;
		for (;;) {
			const c = text[i];
			if (c === undefined || c === '\n' || c === '\r') {
				return wrong(start, 'has a text without its closing quote');
			}
			if (c === '"') {
				i++;
				return null;
			}
			if (c === '\\') {
				const next = text[i + 1];
				if (next === 'u') {
					if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
						return wrong(i, 'has a \\u without its four digits. For a plain backslash, write two');
					}
					i += 6;
				} else if (next !== undefined && '"\\/bfnrt'.includes(next)) i += 2;
				else return wrong(i, 'has one backslash where JSON needs two');
				continue;
			}
			if (c < ' ') {
				return wrong(i, c === '\t' ? 'has a tab inside a text. Write \\t instead' : 'has a sign inside a text that can’t be seen');
			}
			i++;
		}
	};

	/** Something that is no value. */
	const odd = (): JsonProblem => {
		const c = text[i];
		if (c === "'" || c === '`') return wrong(i, 'has single quotes, and JSON needs double ones: "');
		if ('“”„‟«»'.includes(c)) return wrong(i, 'has curly quotes, and JSON needs straight ones: "');
		WORD.lastIndex = i;
		const word = WORD.exec(text)?.[0] ?? c;
		const meant = WORDS.find((w) => w === word.toLowerCase()) ?? (word === 'None' ? 'null' : null);
		if (meant) return wrong(i, `says ${cut(word)}. Write it as ${meant}`);
		if (/^[-+.]?\d/.test(word)) return wrong(i, `has ${cut(word)}, which isn’t a number as JSON writes them`);
		return wrong(i, `has ${cut(word)} where a value should be. If it’s a text, it needs double quotes`);
	};

	const value = (): JsonProblem | null => {
		const c = text[i];
		if (c === '"') return string();
		const word = WORDS.find((w) => text.startsWith(w, i));
		NUMBER.lastIndex = i;
		const got = word ?? NUMBER.exec(text)?.[0];
		if (got === undefined) return odd();
		// `012`, `trueish`: it goes on after what would have been right.
		const after = text[i + got.length];
		if (after !== undefined && /[\w.+-]/.test(after)) return odd();
		i += got.length;
		return null;
	};

	const unclosed = (): JsonProblem => {
		const last = open[open.length - 1];
		return wrong(last.at, `opens a ${last.sign} that is never closed`);
	};

	// `want`: what may come next.
	let want: 'value' | 'first' | 'next' | 'after' = 'value';
	for (;;) {
		const bad = skip();
		if (bad) return bad;
		const c = text[i];
		const last = open[open.length - 1];
		if (c === undefined) {
			if (last) return unclosed();
			return want === 'after' ? null : { says: 'there is nothing in it', line: firstLine, col: 1 };
		}
		if (want === 'after') {
			if (!last) return wrong(i, 'has more after the end');
			if (c === ',') {
				ended = i++;
				want = 'next';
				continue;
			}
			if (c === CLOSER[last.sign]) {
				open.pop();
				ended = ++i;
				continue;
			}
			if (c === '}' || c === ']') {
				return wrong(i, `has a ${c}, but the ${last.sign} of line ${lineOf(last.at)} is still open`);
			}
			if (c === ':') return wrong(i, 'has a colon too many');
			if (c === '=') return wrong(i, 'has a =, and JSON doesn’t');
			return wrong(ended, 'needs a comma at its end'.replace(' at its end', lineOf(ended) === lineOf(i) ? '' : ' at its end'));
		}
		if (last && c === CLOSER[last.sign] && want !== 'value') {
			if (want === 'next' && !relaxed) return wrong(ended, `has a comma too many, before the ${c}`);
			open.pop();
			ended = ++i;
			want = 'after';
			continue;
		}
		if (c === ',') return wrong(i, 'has a comma too many');
		if (last?.sign === '{' && want !== 'value') {
			if (c !== '"') {
				if ("'`“”„".includes(c) || c === '}' || c === ']') return odd();
				WORD.lastIndex = i;
				const name = WORD.exec(text)?.[0];
				return wrong(i, name ? `needs double quotes around the name ${cut(name)}` : `has a ${c} where a name should be`);
			}
			const start = i;
			const bad = string() ?? skip();
			if (bad) return bad;
			if (text[i] !== ':') {
				return wrong(start, `needs a colon after ${cut(text.slice(start, text.indexOf('"', start + 1) + 1))}`);
			}
			i++;
			want = 'value';
			continue;
		}
		if (c === '{' || c === '[') {
			open.push({ sign: c, at: i++ });
			want = 'first';
			continue;
		}
		if (c === '}' || c === ']') return wrong(i, `has a ${c} where a value should be`);
		if (c === ':') return wrong(i, 'has a colon where a value should be');
		const no = value();
		if (no) return no;
		ended = i;
		want = 'after';
	}
}

/** A number as the file writes it: this browser would round it. */
export class LongNumber {
	constructor(readonly text: string) {}
}

/** More digits than a number here can hold. */
const LONG = /\d{16}|\d\.\d{15}/;

/** `text`, which is JSON, with `each` over what stands between its texts. A loop: a
 *  pattern keeps a step for every sign, and a picture inside a text has millions. */
function betweenTexts(text: string, each: (part: string) => string): string {
	const out: string[] = [];
	let i = 0;
	for (;;) {
		const start = text.indexOf('"', i);
		if (start === -1) {
			out.push(each(text.slice(i)));
			return out.join('');
		}
		out.push(each(text.slice(i, start)));
		let end = start;
		let slashes: number;
		do {
			end = text.indexOf('"', end + 1);
			if (end === -1) throw new Error('a text without its end');
			slashes = 0;
			while (text[end - 1 - slashes] === '\\') slashes++;
		} while (slashes % 2 === 1);
		i = end + 1;
		out.push(text.slice(start, i));
	}
}

/** As `JSON.parse`, but long numbers (an account, an id) keep every digit. */
export function parseJson(text: string): unknown {
	const value = JSON.parse(text);
	if (!LONG.test(text)) return value;
	// Marked in the text, so the order and everything else stays the browser's.
	const mark = '\u0000long:';
	try {
		let any = false;
		const marked = betweenTexts(text, (part) =>
			part.replace(/-?\d[\d.eE+-]*/g, (m) => {
				if (!LONG.test(m) || String(Number(m)) === m) return m;
				any = true;
				return JSON.stringify(mark + m);
			})
		);
		if (!any) return value;
		return JSON.parse(marked, (_, v) =>
			typeof v === 'string' && v.startsWith(mark) ? new LongNumber(v.slice(mark.length)) : v
		);
	} catch (e) {
		// It is JSON all the same, with its long numbers as the browser has them.
		console.warn('[json] long numbers are rounded', e);
		return value;
	}
}
