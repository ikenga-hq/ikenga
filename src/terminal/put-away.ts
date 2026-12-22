// Says when a terminal's screen is no longer needed: its last tab was closed
// and its process is over. Apart, so that closing a tab doesn't load xterm.

type Listener = (id: string) => void;
const listeners = new Set<Listener>();

export function onPutAway(fn: Listener): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

export function putAway(id: string): void {
	for (const fn of listeners) fn(id);
}
