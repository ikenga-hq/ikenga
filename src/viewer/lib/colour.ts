// Text cut into blocks for the code viewer, and what the colouring worker says of
// each. Shared by the worker and the page; nothing here needs either.

/** Lines in a block. The browser skips the blocks that are out of sight. */
const LINES = 200;

export interface TextBlock {
	/** Without the line end between it and the next block. */
	text: string;
	/** Its first line, from 0. */
	line: number;
	lines: number;
}

/** `text` in blocks of whole lines. None but the last ends with an empty line: that
 *  one would be lost when a selection across blocks is copied. */
export function blocksOf(text: string): TextBlock[] {
	const out: TextBlock[] = [];
	// A last line end begins no line of its own.
	const end = text.endsWith('\n') ? text.length - 1 : text.length;
	let from = 0;
	let line = 0;
	while (from <= end) {
		let lines = 0;
		let to = from;
		let empty = false;
		do {
			const at = text.indexOf('\n', to);
			const stop = at === -1 || at > end ? end : at;
			empty = stop === to || (stop === to + 1 && text[to] === '\r');
			lines++;
			to = stop + 1;
		} while (to <= end && (lines < LINES || (empty && lines < LINES * 2)));
		out.push({ text: text.slice(from, to - 1), line, lines });
		line += lines;
		from = to;
	}
	return out;
}

/** Colour is not worth the wait, and the memory, beyond this. */
export const COLOUR_UP_TO = 3 * 1024 * 1024;

export interface ColourJob {
	blocks: string[];
	lang: string;
	dark: boolean;
}

/** The runs of one block: length and style, in turns. `styles` are all so far. */
export interface Coloured {
	block: number;
	runs: Uint32Array;
	styles: string[];
}

/** Cuts a block at its runs. What they leave over at the end stays plain. */
export function pieces(text: string, c: Pick<Coloured, 'runs' | 'styles'>): [string, string][] {
	const out: [string, string][] = [];
	let at = 0;
	for (let i = 0; i < c.runs.length && at < text.length; i += 2) {
		out.push([text.slice(at, at + c.runs[i]), c.styles[c.runs[i + 1]] ?? '']);
		at += c.runs[i];
	}
	if (at < text.length) out.push([text.slice(at), '']);
	return out;
}
