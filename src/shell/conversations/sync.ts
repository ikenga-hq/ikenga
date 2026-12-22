// An open conversation knows its name and state before the next read of the
// list does. This hands them on, so the tab, Explorer and seats follow at once.

import { useEffect } from 'react';

import { sessionStore } from '@/conversation/session-store';

import { NEW_CONVERSATION, updateConversation } from './store';

export function useConversationSync(sessionId: string | null): void {
	useEffect(() => {
		if (!sessionId || sessionId === NEW_CONVERSATION) return;
		const store = sessionStore(sessionId);
		const sync = () => {
			const { session, state, problem } = store.getView();
			// A deleted one must not come back into the list.
			if (session && problem?.kind !== 'gone')
				updateConversation(state ? { ...session, state } : session);
		};
		const stop = store.subscribe(sync);
		sync();
		return stop;
	}, [sessionId]);
}
