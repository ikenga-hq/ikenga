// What everything in a timeline needs to know, and what it remembers.

import { createContext, useCallback, useContext, useState } from 'react';
import type { SessionFile } from './files';

export interface TimelineShared {
	sessionId: string;
	engine: string;
	/** The engine that has it now runs on a shared key. */
	sharedKey: boolean;
	cwd: string | null;
	openFiles: (files: SessionFile[], index: number) => void;
	/** What a person opened or closed. Rows far from the screen are not kept
	 *  in the page, so this can't live in them. */
	kept: Map<string, unknown>;
	/** Stop following the end: the person is looking at something. */
	hold: () => void;
}

export const TimelineContext = createContext<TimelineShared | null>(null);

export function useTimeline(): TimelineShared {
	const shared = useContext(TimelineContext);
	if (!shared) throw new Error('used outside a Timeline');
	return shared;
}

/** `useState`, remembered for as long as the timeline is open. `initial`
 *  applies until the person chooses, so a step that fails later still opens. */
export function useKept<T>(key: string, initial: T): [T, (value: T) => void] {
	const { kept } = useTimeline();
	const [, redraw] = useState(0);
	const set = useCallback(
		(value: T) => {
			kept.set(key, value);
			redraw((n) => n + 1);
		},
		[kept, key]
	);
	return [kept.has(key) ? (kept.get(key) as T) : initial, set];
}
