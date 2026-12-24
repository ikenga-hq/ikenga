// What the sidebar's one search box looks for. Not kept: a search from last week is
// no use, and one in another project would hide this one's files.

import { create } from 'zustand';
import { useShellStore } from './shell-store';

interface FindState {
	text: string;
	/** Only in this folder; the whole project without one. */
	within: string | null;
	/** Hidden files and the likes of `node_modules` too, for this search. */
	skipped: boolean;
	/** Goes up when the box should take the keyboard. */
	asked: number;
	setText: (text: string) => void;
	findIn: (folder: string) => void;
	findEverywhere: () => void;
	includeSkipped: () => void;
	clear: () => void;
}

const NOTHING = { text: '', within: null, skipped: false };

export const useFindStore = create<FindState>((set) => ({
	...NOTHING,
	asked: 0,
	setText: (text) => set(text === '' ? { text, skipped: false } : { text }),
	findIn: (within) => set((s) => ({ within, asked: s.asked + 1 })),
	findEverywhere: () => set((s) => ({ within: null, asked: s.asked + 1 })),
	// Its button goes; the keyboard mustn't be left nowhere.
	includeSkipped: () => set((s) => ({ skipped: true, asked: s.asked + 1 })),
	clear: () => set(NOTHING),
}));

let project = useShellStore.getState?.()?.activeProjectId;
useShellStore.subscribe?.((s) => {
	if (s.activeProjectId === project) return;
	project = s.activeProjectId;
	useFindStore.getState().clear();
});
