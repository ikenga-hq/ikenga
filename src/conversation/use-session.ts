import { useMemo, useSyncExternalStore } from 'react';
import type { SessionView } from './contract';
import { sessionStore } from './session-store';

/** Follow a conversation while mounted. Every view of the same one on this
 *  device shares a connection. */
export function useSession(sessionId: string): SessionView {
	const store = useMemo(() => sessionStore(sessionId), [sessionId]);
	return useSyncExternalStore(store.subscribe, store.getView);
}
