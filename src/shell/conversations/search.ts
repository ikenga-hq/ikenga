// Searching what was said in conversations (docs/chat/spec.md §6.7), for ⌘K
// and for Chats on the phone. The server answers a moment's work at a time;
// this asks for the rest until there is none, or until the words change.
// State only: no drawing, and no QueryClient, which the phone hasn't got.

import { useCallback, useEffect, useState } from 'react';

import { type FoundSession, sessionSearch } from '@/lib/tauri-cmd';
import type { SessionRow } from '@/lib/transport/chat-client';
import { useConversationsEnabled } from './store';

/** Typing goes on for at least this long between letters. */
export const SEARCH_WAIT_MS = 180;
/** The server refuses more; nobody looks for a whole paragraph. */
const MAX_QUERY = 200;
/** Conversations looked for before it stops: more is a reason to type more. */
const ENOUGH = 50;

export interface ConversationSearch {
	/** Named so, archived ones and other projects' too. */
	titles: SessionRow[];
	/** Where it was said, newest activity first. */
	found: FoundSession[];
	searching: boolean;
	/** It stopped with enough; there are others. */
	more: boolean;
	error: string | null;
	retry: () => void;
}

type State = Omit<ConversationSearch, 'retry'> & { query: string };
const NOTHING: State = {
	query: '',
	titles: [],
	found: [],
	searching: false,
	more: false,
	error: null,
};

/** Search as the person types. Finds nothing while conversations are off. */
export function useConversationSearch(text: string, wanted = true): ConversationSearch {
	const enabled = useConversationsEnabled();
	const typed = text.trim();
	const query = enabled && wanted && typed.length <= MAX_QUERY ? typed : '';
	const [state, setState] = useState<State>(NOTHING);
	const [again, setAgain] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `again` starts it over.
	useEffect(() => {
		if (!query) {
			setState(NOTHING);
			return;
		}
		let live = true;
		const search = async () => {
			let next: string | null = null;
			let titles: SessionRow[] = [];
			const found = new Map<string, FoundSession>();
			try {
				do {
					const r = await sessionSearch(query, next);
					if (!live) return;
					if (next === null) titles = r.titles;
					// One that something happened in meanwhile is read twice.
					for (const f of r.found) found.set(f.id, f);
					next = r.next;
					setState({
						query,
						titles,
						found: [...found.values()],
						searching: next !== null && found.size < ENOUGH,
						more: next !== null,
						error: null,
					});
				} while (next !== null && found.size < ENOUGH);
			} catch (e) {
				if (!live) return;
				const error = e instanceof Error ? e.message : String(e);
				setState({
					query,
					titles,
					found: [...found.values()],
					searching: false,
					more: false,
					error,
				});
			}
		};
		const timer = setTimeout(() => void search(), SEARCH_WAIT_MS);
		return () => {
			live = false;
			clearTimeout(timer);
		};
	}, [query, again]);
	const retry = useCallback(() => {
		setState(NOTHING);
		setAgain((n) => n + 1);
	}, []);
	// An answer about other words is no answer to these.
	const now = state.query === query ? state : { ...NOTHING, searching: query !== '' };
	return { ...now, retry };
}
