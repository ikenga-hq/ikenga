// Says what happened to someone who can't see it: whole paragraphs, requests,
// answers and ends of turns, never each streamed word (docs/chat/spec.md §9.5).

import { useEffect, useRef, useState } from 'react';

import type { SessionView, Turn } from './contract';
import { engineName } from './engine-logo';
import { failureOf } from './items';
import { duration } from './text';

/** Markdown as it would be read out. */
export function spoken(markdown: string): string {
	return markdown
		.replace(/^ {0,3}(```|~~~)[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^\n]*$|$(?![\s\S]))/gm, 'Code block.')
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, 'Picture: $1')
		.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
		.replace(/^\s*(?:#{1,6}|>|[-*+])\s+/gm, '')
		.replace(/[*_`~|]+/g, '')
		.replace(/\s+/g, ' ')
		.trim();
}

/** How much of `text` has finished arriving. */
function finished(text: string, streaming: boolean): number {
	if (!streaming) return text.length;
	const at = text.lastIndexOf('\n\n');
	// An odd number of fences: the last paragraph break is inside code.
	const done = Math.max(at, 0);
	return (text.slice(0, done).match(/^ {0,3}(```|~~~)/gm)?.length ?? 0) % 2 ? 0 : done;
}

export interface Heard {
	/** Item key → how much of it was said, or which state. */
	said: Map<string, number | string>;
}

/** What is new in the last turns since `heard`, which it brings up to date. */
export function whatToSay(
	turns: readonly Turn[],
	engine: string,
	heard: Heard,
	sharedKey = false
): string[] {
	const name = engineName(engine);
	const out: string[] = [];
	const once = (key: string, state: string, text: string) => {
		if (heard.said.get(key) === state) return;
		heard.said.set(key, state);
		out.push(text);
	};
	for (const turn of turns.slice(-2)) {
		for (const item of turn.items) {
			if (item.type === 'text') {
				const from = Number(heard.said.get(item.key) ?? 0);
				const to = finished(item.text, item.streaming);
				if (to > from) {
					heard.said.set(item.key, to);
					const text = spoken(item.text.slice(from, to));
					if (text) out.push(text);
				}
			} else if (item.type === 'ask') {
				const { resolved } = item.ask;
				if (!resolved) once(item.key, 'open', `${name} needs you: it asks for permission.`);
				else {
					const by = resolved.by?.name ? ` by ${resolved.by.name}` : '';
					const word =
						{ allowed: 'Allowed', denied: 'Denied' }[resolved.outcome] ?? 'Request closed';
					once(item.key, 'closed', `${word}${by}.`);
				}
			} else if (item.type === 'question') {
				if (item.question.resolved) once(item.key, 'closed', 'Question closed.');
				else once(item.key, 'open', `${name} has a question for you.`);
			} else if (item.type === 'notice') once(item.key, 'said', item.text);
		}
		if (turn.end && !turn.id.startsWith('between:')) {
			const failure = failureOf(turn.end, engine, sharedKey && turn.engine === 'claude-code');
			const took = turn.end.durationMs === null ? '' : ` in ${duration(turn.end.durationMs)}`;
			once(
				`end:${turn.id}`,
				'said',
				failure
					? `${failure.title}. ${failure.body}`
					: turn.end.reason === 'cancelled'
						? 'Stopped.'
						: `Finished${took}.`
			);
		}
	}
	return out;
}

export function Announcer({ view, engine }: { view: SessionView; engine: string }) {
	const heard = useRef<Heard | null>(null);
	const count = useRef(0);
	const [lines, setLines] = useState<{ n: number; text: string }[]>([]);
	const { turns, hasEarlier } = view;
	const sharedKey = view.session?.account === 'shared';
	useEffect(() => {
		// History isn't news: what is there when it opens is only noted.
		if (!heard.current) {
			if (!turns.length && hasEarlier) return;
			heard.current = { said: new Map() };
			whatToSay(turns, engine, heard.current, sharedKey);
			return;
		}
		const news = whatToSay(turns, engine, heard.current, sharedKey);
		if (!news.length) return;
		setLines((l) => [...l, ...news.map((text) => ({ n: count.current++, text }))].slice(-6));
	}, [turns, hasEarlier, engine, sharedKey]);
	return (
		<div className="tl-sr" role="status" aria-live="polite" aria-atomic="false">
			{lines.map((l) => (
				<p key={l.n}>{l.text}</p>
			))}
		</div>
	);
}
