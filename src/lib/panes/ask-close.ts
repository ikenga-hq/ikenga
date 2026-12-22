// The one question before closing: what is unsaved, and what is still running.

import { create } from 'zustand';

export interface CloseAsk {
	/** How many tabs would close. */
	tabs: number;
	/** Files with unsaved edits. */
	unsaved: string[];
	/** Terminals that run something, by id. */
	running: string[];
	/** Why saving failed, file by file. Nothing was closed. */
	problems: { name: string; why: string }[];
}

export interface CloseAnswer {
	unsaved: 'save' | 'discard';
	running: 'keep' | 'end';
}

interface State {
	ask: CloseAsk | null;
	/** Set while the dialog is in the page. */
	hosts: number;
	reply: (a: CloseAnswer | null) => void;
}

export const useCloseAsk = create<State>(() => ({ ask: null, hosts: 0, reply: () => {} }));

/** `null`: change nothing. So is a question that can't be shown, and a second
 *  one while the first is up. */
export function askClose(ask: CloseAsk): Promise<CloseAnswer | null> {
	const s = useCloseAsk.getState();
	if (s.hosts === 0 || s.ask) return Promise.resolve(null);
	return new Promise((resolve) => {
		useCloseAsk.setState({
			ask,
			reply: (a) => {
				useCloseAsk.setState({ ask: null, reply: () => {} });
				resolve(a);
			},
		});
	});
}
