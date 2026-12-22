// A conversation's state as a shape and a word; colour only repeats it
// (docs/chat/design/README.md, decision 11).

import type { SessionState } from '@/lib/transport/chat-client';
import type { ConnectionProblem } from './files';
import './conversation.css';

type Mark = SessionState | 'offline' | 'reconnecting';

const DISC = 'M6 1.5a4.5 4.5 0 1 0 0 9a4.5 4.5 0 1 0 0-9Z';

const MARKS: Record<Mark, { word: string; path: string; filled?: true; tone?: string }> = {
	needs_you: { word: 'Needs you', path: 'M6 .6 11.4 6 6 11.4 .6 6Z', filled: true, tone: 'needs' },
	starting: { word: 'Starting', path: DISC, filled: true, tone: 'live' },
	running: { word: 'Working', path: DISC, filled: true, tone: 'live' },
	idle: { word: 'Ready', path: 'M6 2a4 4 0 1 0 0 8a4 4 0 1 0 0-8Z' },
	failed: { word: 'Failed', path: 'M2 2 10 10M10 2 2 10', tone: 'bad' },
	interrupted: { word: 'Interrupted', path: 'M2 2 10 10M10 2 2 10', tone: 'bad' },
	parked: { word: 'Parked', path: 'M4 2v8M8 2v8' },
	in_terminal: { word: 'In a terminal', path: 'M2 3 5.5 6 2 9M6.5 10H11' },
	offline: { word: 'Offline', path: 'M1.5 6h9' },
	reconnecting: { word: 'Reconnecting', path: 'M10 6a4 4 0 1 1-1.5-3.1' },
};

/** What to show for a conversation that may not be reachable right now. */
export function markOf(state: SessionState, problem: ConnectionProblem | null): Mark {
	return problem?.kind === 'offline' || problem?.kind === 'reconnecting' ? problem.kind : state;
}

export function stateWord(mark: Mark): string {
	return MARKS[mark].word;
}

export function StateMark({ state, word = false }: { state: Mark; word?: boolean }) {
	const m = MARKS[state];
	const mark = (
		// biome-ignore lint/a11y/noSvgWithoutTitle: it has a label, or its word next to it.
		<svg
			className="tl-mk"
			data-tone={m.tone}
			viewBox="0 0 12 12"
			fill={m.filled ? 'currentColor' : 'none'}
			stroke={m.filled ? undefined : 'currentColor'}
			strokeWidth={m.filled ? undefined : 2}
			{...(word ? { 'aria-hidden': true } : { role: 'img', 'aria-label': m.word })}
		>
			<path d={m.path} />
		</svg>
	);
	if (!word) return mark;
	return (
		<span className="tl-st">
			{mark}
			{m.word}
		</span>
	);
}
