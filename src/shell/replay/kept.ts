// Whether Replay is open somewhere and where one is in it. Not in the pane: opening a file beside
// it, or another tab over it, draws the pane anew.

import { create } from 'zustand';

import type { Filter } from './model';

export interface AgentAt {
	/** The call that began it. */
	call: string;
	id: string | null;
	name: string;
}

export interface Kept {
	/** The step that is looked at, or `SUMMARY`. */
	picked: string | null;
	/** Only the steps about this file. */
	file: { key: string; path: string } | null;
	filter: Filter;
	text: string;
	/** Narrow panes show the list or the step, not both. */
	inDetail: boolean;
	/** The agents one has gone into, each at work for the one before. */
	agents: readonly AgentAt[];
	/** How many steps there were when the person last was at the end. */
	known: number | null;
}

export const SUMMARY = 'summary';

const NEW: Kept = {
	agents: [],
	file: null,
	picked: null,
	filter: 'all',
	text: '',
	inDetail: false,
	known: null,
};

interface State {
	/** By the terminal or conversation. */
	open: Readonly<Record<string, boolean>>;
	/** By the source of the steps. */
	at: Readonly<Record<string, Kept>>;
}

const useKeptStore = create<State>(() => ({ open: {}, at: {} }));

const without = <T>(all: Readonly<Record<string, T>>, drop: (key: string) => boolean) =>
	Object.fromEntries(Object.entries(all).filter(([k]) => !drop(k)));

export const useReplayOpen = (of: string): boolean => useKeptStore((s) => s.open[of] ?? false);

export const openReplay = (of: string): void =>
	useKeptStore.setState((s) => ({ open: { ...s.open, [of]: true } }));

export const closeReplay = (of: string): void =>
	useKeptStore.setState((s) => ({ open: without(s.open, (k) => k === of) }));

/** After leaving it on purpose, the next look begins anew. */
export const forget = (source: string): void =>
	useKeptStore.setState((s) => ({
		at: without(s.at, (k) => k === source || k.startsWith(`${source} `)),
	}));

export function useKept(source: string): [Kept, (change: Partial<Kept>) => void] {
	const at = useKeptStore((s) => s.at[source] ?? NEW);
	const set = (change: Partial<Kept>) =>
		useKeptStore.setState((s) => ({
			at: { ...s.at, [source]: { ...(s.at[source] ?? NEW), ...change } },
		}));
	return [at, set];
}
