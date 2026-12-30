// Whether the server this browser shows is out of reach, for places that keep what
// they have read and switch off what needs it. The banner under the title row says
// more about it (`shell/connection-banner.tsx`), from the same facts.
//
// By the events socket: every browser session has it, and it never stops trying.
// `null` in the desktop app, whose files are its own.

import { create } from 'zustand';

import { isBrowserHost } from '.';
import { connectionStateStore } from './connection-state';

/** A drop shorter than this isn't worth switching anything off. */
const QUIET_MS = 1_500;

/** The reason on whatever is off meanwhile. */
export const OUT_OF_REACH = 'The server is out of reach.';

export const useReach = create<{ since: number | null }>(() => ({ since: null }));

/** Since when, or `null`: it can be reached. */
export const useOutOfReach = (): number | null => useReach((s) => s.since);
export const isOutOfReach = (): boolean => useReach.getState().since !== null;

let offlineAt: number | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

function look(): void {
	clearTimeout(timer);
	offlineAt = navigator.onLine === false ? (offlineAt ?? Date.now()) : null;
	const down = connectionStateStore.isDown('events') ? connectionStateStore.get().since : null;
	const at = offlineAt ?? down;
	const since = at !== null && isBrowserHost() ? at : null;
	const set = () => useReach.getState().since !== since && useReach.setState({ since });
	const wait = since === null ? 0 : since + QUIET_MS - Date.now();
	if (wait > 0) timer = setTimeout(set, wait);
	else set();
}

if (typeof window !== 'undefined') {
	connectionStateStore.subscribe(look);
	window.addEventListener('online', look);
	window.addEventListener('offline', look);
}
