// Which screen of the remote client is showing. `boot/primary.tsx` mounts the
// client without a router, so the screen lives in the browser's own history
// state: the phone's back gesture leaves a conversation, not the app, and a
// reload comes back to it.

import { useCallback, useEffect, useState } from 'react';

import type { ConversationSource } from '@/lib/conversation/use-conversation';

export type RemoteView =
	| { kind: 'home' }
	| { kind: 'new-run' }
	| { kind: 'conversation'; source: ConversationSource; title: string | null };

const HOME: RemoteView = { kind: 'home' };

function stored(): RemoteView {
	const v = (window.history.state as { remoteView?: RemoteView } | null)?.remoteView;
	return v && typeof v === 'object' && 'kind' in v ? v : HOME;
}

function stateWith(view: RemoteView) {
	return { ...(window.history.state ?? {}), remoteView: view };
}

export function useRemoteView() {
	const [view, setView] = useState<RemoteView>(stored);

	useEffect(() => {
		const onPop = () => setView(stored());
		window.addEventListener('popstate', onPop);
		return () => window.removeEventListener('popstate', onPop);
	}, []);

	/** Go to a screen. `replace` when back should skip the current one. */
	const open = useCallback((next: RemoteView, opts: { replace?: boolean } = {}) => {
		if (opts.replace) window.history.replaceState(stateWith(next), '');
		else window.history.pushState(stateWith(next), '');
		setView(next);
	}, []);

	const goHome = useCallback(() => {
		window.history.replaceState(stateWith(HOME), '');
		setView(HOME);
	}, []);

	return { view, open, goHome };
}
