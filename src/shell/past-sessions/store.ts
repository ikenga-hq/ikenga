// Where one is in the list of past sessions. Not in the page: another tab over it, or a file opened
// beside it, draws the page anew.

import { create } from 'zustand';

import { usePaneStore } from '@/lib/panes/pane-store';
import type { PaneView } from '@/lib/panes/types';

export const PAST_SESSIONS: PaneView = { kind: 'route', path: '/past-sessions' };

/** One tab: opened again it is gone to. */
export const openPastSessions = (): void => {
	const panes = usePaneStore.getState();
	panes.addTab(panes.focusedId, PAST_SESSIONS);
};

interface Place {
	scope: 'project' | 'all';
	text: string;
	/** How far down. */
	top: number;
	/** The one that is looked at, or was last. */
	key: string | null;
	replaying: boolean;
	set: (change: Partial<Omit<Place, 'set'>>) => void;
}

export const usePlace = create<Place>((set) => ({
	scope: 'project',
	text: '',
	top: 0,
	key: null,
	replaying: false,
	set,
}));
