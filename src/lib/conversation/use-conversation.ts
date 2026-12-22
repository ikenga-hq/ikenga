// Reads one conversation and keeps it fresh by asking again while it is live.
// Polling is deliberate: there is no streaming protocol for this yet.

import { useCallback, useEffect, useRef, useState } from 'react';

import {
	type ChatEvent,
	type ChiCacheRow,
	type ChiRunResult,
	chiList,
	chiStatus,
	claudeReadJsonl,
} from '@/lib/tauri-cmd';

import {
	type ConversationItem,
	conversationFromEvents,
	conversationFromRun,
	isRunLive,
	tailCount,
} from './model';

/** What to read: a Claude session's transcript, or a Chi run. */
export type ConversationSource =
	{ kind: 'claude'; sessionId: string } | { kind: 'run'; runId: string };

const POLL_MS = 4000;
const FIRST_TAIL = 200;
const TAIL_STEP = 400;
/** Rows searched for a run's engine and session id (`chi_list`'s maximum). */
const RUN_LOOKUP = 200;

export interface Conversation {
	items: ConversationItem[];
	/** The run's row, once found (`null` for a plain Claude session). */
	run: ChiCacheRow | null;
	/** The run's state now (`null` for a plain Claude session). */
	status: ChiRunResult | null;
	/** Only the run's text output is available, not its steps. */
	textOnly: boolean;
	hasEarlier: boolean;
	loading: boolean;
	error: string | null;
}

const EMPTY: Conversation = {
	items: [],
	run: null,
	status: null,
	textOnly: false,
	hasEarlier: false,
	loading: true,
	error: null,
};

function fromTranscript(events: ChatEvent[], tail: number) {
	return { items: conversationFromEvents(events), hasEarlier: tailCount(events) === tail };
}

/** One read. `known` spares looking a run's row up again once its session id
 *  is known. */
export async function readConversation(
	source: ConversationSource,
	tail: number,
	known: ChiCacheRow | null = null
): Promise<Omit<Conversation, 'loading' | 'error'>> {
	if (source.kind === 'claude') {
		const events = await claudeReadJsonl(source.sessionId, tail);
		return { ...fromTranscript(events, tail), run: null, status: null, textOnly: false };
	}
	const { runId } = source;
	const needsRow = !known || (known.engine_id === 'claude-code' && !known.external_id);
	const [status, rows] = await Promise.all([
		chiStatus(runId),
		needsRow ? chiList(null, RUN_LOOKUP) : null,
	]);
	const run = rows?.find((r) => r.run_id === runId) ?? known;
	if (run?.engine_id === 'claude-code' && run.external_id) {
		// The transcript has the steps; the run's own output only its text. A
		// run that has just started, or whose log is gone, has only the latter.
		const events = await claudeReadJsonl(run.external_id, tail).catch(() => null);
		if (events) {
			const read = fromTranscript(events, tail);
			if (read.items.length > 0) return { ...read, run, status, textOnly: false };
		}
	}
	return {
		items: conversationFromRun({ runId, prompt: run?.brief, output: status.output }),
		run,
		status,
		textOnly: true,
		hasEarlier: false,
	};
}

/**
 * `live` says whether a Claude session may still grow (a run knows that
 * itself). `source` must keep its identity between renders.
 */
export function useConversation(
	source: ConversationSource,
	live: boolean
): Conversation & { showEarlier: () => void; refresh: () => void } {
	const [state, setState] = useState<Conversation>(EMPTY);
	const [tail, setTail] = useState(FIRST_TAIL);
	const run = useRef<ChiCacheRow | null>(null);
	const [nonce, setNonce] = useState(0);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `nonce` re-reads on demand.
	useEffect(() => {
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		// One read at a time: the next is scheduled when this one is done, so a
		// slow connection never stacks them.
		const read = async () => {
			let again = live;
			if (!document.hidden) {
				try {
					const next = await readConversation(source, tail, run.current);
					if (stopped) return;
					run.current = next.run;
					if (next.status) again = isRunLive(next.status.status);
					setState({ ...next, loading: false, error: null });
				} catch (e) {
					if (stopped) return;
					// Keep what is on screen; a dropped connection is retried.
					again = true;
					setState((s) => ({ ...s, loading: false, error: errorText(e) }));
				}
			} else {
				again = true;
			}
			if (again && !stopped) timer = setTimeout(() => void read(), POLL_MS);
		};
		void read();
		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	}, [source, live, tail, nonce]);

	return {
		...state,
		showEarlier: useCallback(() => setTail((t) => t + TAIL_STEP), []),
		refresh: useCallback(() => setNonce((n) => n + 1), []),
	};
}

function errorText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
