// A change to a file, line by line.

import { structuredPatch } from 'diff';
import { memo } from 'react';

import type { Step } from './contract';
import { useKept } from './timeline-context';

type Diff = Step['diffs'][number];
interface Line {
	/** `+`, `-`, a space, or `…` where unchanged lines are left out. */
	mark: string;
	text: string;
	n: number | null;
}
export interface DiffLines {
	lines: Line[];
	added: number;
	removed: number;
	/** Only a new file's line numbers are known: an edit says what it
	 *  replaced, not where. */
	numbered: boolean;
}

/** Shown before "Show more". */
const SHORT = 60;

const read = new WeakMap<Diff, DiffLines>();

export function diffLines(diff: Diff): DiffLines {
	const known = read.get(diff);
	if (known) return known;
	const rows = (s: string) => (s === '' ? [] : s.replace(/\n$/, '').split('\n'));
	let lines: Line[];
	if (diff.oldText === null) {
		lines = rows(diff.newText).map((text, i) => ({ mark: '+', text, n: i + 1 }));
	} else {
		const patch = structuredPatch('', '', diff.oldText, diff.newText, '', '', {
			context: 3,
			timeout: 150,
		});
		lines = patch
			? patch.hunks.flatMap((hunk, i) => [
					...(i ? [{ mark: '…', text: '', n: null }] : []),
					...hunk.lines
						.filter((l) => !l.startsWith('\\'))
						.map((l) => ({ mark: l[0], text: l.slice(1), n: null })),
				])
			: [
					// Too different to compare in time: all of the old, then the new.
					...rows(diff.oldText).map((text) => ({ mark: '-', text, n: null })),
					...rows(diff.newText).map((text) => ({ mark: '+', text, n: null })),
				];
	}
	const count = (mark: string) => lines.filter((l) => l.mark === mark).length;
	const result = {
		lines,
		added: count('+'),
		removed: count('-'),
		numbered: diff.oldText === null,
	};
	read.set(diff, result);
	return result;
}

const SPOKEN: Record<string, string> = { '+': 'Added: ', '-': 'Removed: ' };

export const DiffBody = memo(function DiffBody({ diff, id }: { diff: Diff; id: string }) {
	const { lines, numbered } = diffLines(diff);
	const [all, showAll] = useKept(`diff:${id}`, false);
	const shown = all || lines.length <= SHORT + 10 ? lines : lines.slice(0, SHORT);
	return (
		<>
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls sideways, so the keyboard must reach it. */}
			<section className="tl-scr" tabIndex={0} aria-label={`Change to ${diff.path}`}>
				<pre className="tl-diff" data-numbered={numbered || undefined}>
					{shown.map((l, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: a diff never changes.
						<span key={i} data-line={l.mark}>
							<i aria-hidden>{l.n ?? ''}</i>
							<s aria-hidden>{l.mark === '-' ? '−' : l.mark}</s>
							<code>
								{SPOKEN[l.mark] && <span className="tl-sr">{SPOKEN[l.mark]}</span>}
								{l.text || ' '}
							</code>
						</span>
					))}
				</pre>
			</section>
			{shown.length < lines.length && (
				<button type="button" className="tl-more" onClick={() => showAll(true)}>
					Show {lines.length - shown.length} more lines
				</button>
			)}
		</>
	);
});
