// Which Home a person has: the new one, or the widget canvas it replaced.
//
// Nobody loses a canvas they arranged: if the saved layout differs from every
// layout the app ever shipped, that canvas stays their Home until they choose
// otherwise. The canvas saved its layout on every visit, moved or not, so a
// saved layout alone means nothing; it has to be compared.

import { create } from 'zustand';

export type HomeView = 'today' | 'widgets';

export const LS_LAYOUT = 'ikenga:home:layout';
export const LS_VIEW = 'ikenga:home:view';

type Placed = { id: string; x: number; y: number; w: number; h: number };
const at = (id: string, x: number, y: number, w: number, h: number): Placed => ({ id, x, y, w, h });

const SAME_EVER_SINCE = [
	at('greeting', 20, 30, 560, 320),
	at('quick', 620, 30, 400, 240),
	at('pad', 1060, 30, 320, 240),
	at('tasks', 620, 300, 360, 240),
	at('inbox', 1020, 300, 360, 240),
	at('boards', 620, 570, 360, 200),
];
/** Every default layout shipped so far (`DEFAULT_LAYOUT` in `widget-canvas.tsx`). */
const UNTOUCHED_LAYOUTS: Placed[][] = [
	[...SAME_EVER_SINCE, at('finance', 20, 380, 440, 260)],
	[...SAME_EVER_SINCE, at('sessions', 20, 380, 440, 260), at('finance', 20, 660, 440, 200)],
];

function sameLayout(a: readonly Placed[], b: readonly Placed[]): boolean {
	if (a.length !== b.length) return false;
	const key = (p: Placed) => `${p.id}:${p.x},${p.y},${p.w},${p.h}`;
	const have = new Set(a.map(key));
	return b.every((p) => have.has(key(p)));
}

/** The layout someone arranged, or `null` when they never did (or it can't be
 *  read: then nothing is overwritten until they arrange one). */
export function savedLayout(): Placed[] | null {
	try {
		const saved: unknown = JSON.parse(localStorage.getItem(LS_LAYOUT) ?? 'null');
		if (!Array.isArray(saved) || saved.length === 0) return null;
		return UNTOUCHED_LAYOUTS.some((known) => sameLayout(saved, known)) ? null : saved;
	} catch {
		return null;
	}
}

function chosenView(): HomeView {
	try {
		const chosen = localStorage.getItem(LS_VIEW);
		if (chosen === 'today' || chosen === 'widgets') return chosen;
	} catch {
		// no storage: nothing was arranged either
	}
	return savedLayout() ? 'widgets' : 'today';
}

interface HomeViewState {
	view: HomeView;
	/** The canvas is open from the new Home, which is still the person's Home. */
	visiting: boolean;
	choose: (view: HomeView) => void;
	/** Customize: look at (and arrange) the canvas without giving up this Home. */
	visitWidgets: () => void;
}

export const useHomeView = create<HomeViewState>((set) => {
	const remember = (view: HomeView) => {
		try {
			localStorage.setItem(LS_VIEW, view);
		} catch {
			// kept for this run only
		}
	};
	return {
		view: chosenView(),
		visiting: false,
		choose: (view) => {
			remember(view);
			set({ view, visiting: false });
		},
		visitWidgets: () => {
			// Said out loud now, or arranging a widget would quietly make the
			// canvas this person's Home on the next start.
			remember('today');
			set({ visiting: true });
		},
	};
});

/** Test seam: what a fresh start would show. */
export function __reloadHomeViewForTests(): void {
	useHomeView.setState({ view: chosenView(), visiting: false });
}
