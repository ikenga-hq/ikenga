// What search text means and how well something matches it. Pure.

export type GroupId =
	| 'sessions'
	| 'conversations'
	| 'messages'
	| 'files'
	| 'artifacts'
	| 'actions'
	| 'settings';

const PREFIX: Readonly<Record<string, GroupId>> = {
	'>': 'actions',
	'@': 'sessions',
	'/': 'files',
};

export interface SearchText {
	/** What a leading `>`, `@` or `/` asks for. Conversations, and what was said
	 *  in them, come with sessions. */
	only: GroupId | null;
	/** What to look for, without that first character. */
	text: string;
}

export function readSearchText(raw: string): SearchText {
	const typed = raw.trimStart();
	const only = PREFIX[typed[0] ?? ''] ?? null;
	return { only, text: (only ? typed.slice(1) : typed).trim() };
}

export const wordsOf = (text: string): string[] => text.toLowerCase().split(/\s+/).filter(Boolean);

const startsWord = (hay: string, at: number) => at === 0 || !/[\p{L}\p{N}]/u.test(hay[at - 1]!);

/** 0 is no match. Every word must be found: in the label, or, for less, in
 *  the words that go with it. One word may also be the label's initials. */
export function scoreOf(text: string, label: string, also = ''): number {
	const words = wordsOf(text);
	if (words.length === 0) return 0;
	const hay = label.toLowerCase();
	const rest = also.toLowerCase();
	let score = 0;
	for (const word of words) {
		let at = hay.indexOf(word);
		let best = at < 0 ? 0 : 2;
		for (; at >= 0; at = hay.indexOf(word, at + 1)) {
			if (startsWord(hay, at)) {
				best = at === 0 ? 4 : 3;
				break;
			}
		}
		if (!best && rest.includes(word)) best = 1;
		if (!best && words.length === 1 && word.length > 1) {
			const initials = wordsOf(hay)
				.map((w) => w[0])
				.join('');
			if (initials.startsWith(word)) best = 1;
		}
		if (!best) return 0;
		score += best;
	}
	score /= words.length;
	const whole = words.join(' ');
	return score + (hay === whole ? 2 : hay.includes(whole) ? 1 : 0);
}

/** The ones that match, best first; equals keep the order they came in. */
export function rank<T extends { label: string; also?: string }>(
	items: readonly T[],
	text: string
): T[] {
	return items
		.map((item) => ({ item, score: scoreOf(text, item.label, item.also) }))
		.filter((r) => r.score > 0)
		.sort((a, b) => b.score - a.score)
		.map((r) => r.item);
}

/** `text` cut where it matches, for marking. `phrase` marks it as one piece. */
export function marked(
	text: string,
	query: string,
	phrase = false
): Array<{ text: string; hit: boolean }> {
	const words = phrase ? [query.trim().toLowerCase()].filter(Boolean) : wordsOf(query);
	const lower = text.toLowerCase();
	// Lower-casing a few letters changes their length; don't mark the wrong ones.
	if (words.length === 0 || lower.length !== text.length) return [{ text, hit: false }];
	const on = new Array<boolean>(text.length).fill(false);
	for (const w of words) {
		for (let at = lower.indexOf(w); at >= 0; at = lower.indexOf(w, at + w.length)) {
			on.fill(true, at, at + w.length);
		}
	}
	const out: Array<{ text: string; hit: boolean }> = [];
	for (let i = 0; i < text.length; i++) {
		const last = out[out.length - 1];
		if (last && last.hit === on[i]) last.text += text[i];
		else out.push({ text: text[i]!, hit: on[i]! });
	}
	return out;
}

// ─── Files ──────────────────────────────────────────────────────────────────

const slashes = (p: string) => p.replace(/\\/g, '/');

export function fileName(path: string): string {
	return slashes(path).replace(/\/+$/, '').split('/').pop() ?? path;
}

/** The folder a file is in, from the project's folder down. `''` at its top. */
export function folderIn(path: string, root: string): string {
	const full = slashes(path);
	const base = slashes(root).replace(/\/+$/, '');
	const dir = full.slice(0, Math.max(0, full.lastIndexOf('/')));
	if (dir === base) return '';
	return dir.startsWith(`${base}/`) ? dir.slice(base.length + 1) : dir;
}

/** Names that start with the text first, then the ones nearer the top. The
 *  search itself decides what is in the list; this only orders it. */
export function orderFiles(paths: readonly string[], text: string): string[] {
	const depth = (p: string) => slashes(p).split('/').length;
	return paths
		.map((path) => ({ path, score: scoreOf(text, fileName(path)), depth: depth(path) }))
		.sort((a, b) => b.score - a.score || a.depth - b.depth || a.path.localeCompare(b.path))
		.map((r) => r.path);
}
