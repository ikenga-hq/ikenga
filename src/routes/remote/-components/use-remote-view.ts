// Which screen of the remote client is showing. `boot/primary.tsx` mounts the
// client without a router, so the screen lives in the browser's own history
// state: the phone's back gesture leaves a conversation, not the app, and a
// reload comes back to it.
//
// The open conversation is in the address too, `/remote?session=<id>`
// (docs/chat/spec.md §9.4), so a link, a restart and a sign-in keep it.

import { useCallback, useEffect, useState } from 'react';

import type { ConversationSource } from '@/lib/conversation/use-conversation';
import { usePaneScope } from '@/shell/panes/pane-scope';

import { remoteUrl, sessionInUrl } from './phone-model';

export type PhoneTab = 'needs' | 'chats' | 'projects';

export type RemoteView =
	/** `tab` and `project` (Chats, narrowed to one) are the three-tab client's. */
	| { kind: 'home'; tab?: PhoneTab; project?: string }
	| { kind: 'new-run' }
	/** A run, or a Claude session in a terminal, read only. */
	| { kind: 'conversation'; source: ConversationSource; title: string | null }
	/** A conversation the server owns. */
	| { kind: 'session'; sessionId: string }
	| { kind: 'new-session'; projectId?: string }
	| { kind: 'file'; path: string }
	| { kind: 'more' };

const HOME: RemoteView = { kind: 'home' };

function inState(): RemoteView | null {
	const v = (window.history.state as { remoteView?: RemoteView } | null)?.remoteView;
	return v && typeof v === 'object' && 'kind' in v ? v : null;
}

function stored(ownsUrl: boolean): RemoteView {
	const sessionId = ownsUrl ? sessionInUrl(window.location.search) : null;
	return sessionId ? { kind: 'session', sessionId } : (inState() ?? HOME);
}

function stateWith(view: RemoteView) {
	return { ...(window.history.state ?? {}), remoteView: view };
}

/** Opened straight at a conversation: put the list behind it, so Back goes
 *  there instead of out of the app. */
function seedHistory(): void {
	const sessionId = sessionInUrl(window.location.search);
	if (!sessionId || inState()) return;
	window.history.replaceState(stateWith({ kind: 'home', tab: 'chats' }), '', remoteUrl(null));
	window.history.pushState(stateWith({ kind: 'session', sessionId }), '', remoteUrl(sessionId));
}

export function useRemoteView() {
	// Inside a workspace pane the address belongs to the workspace.
	const ownsUrl = usePaneScope() === null && /^\/remote\/?$/.test(window.location.pathname);
	const [view, setView] = useState<RemoteView>(() => {
		if (ownsUrl) seedHistory();
		return stored(ownsUrl);
	});

	useEffect(() => {
		const onPop = () => setView(stored(ownsUrl));
		window.addEventListener('popstate', onPop);
		return () => window.removeEventListener('popstate', onPop);
	}, [ownsUrl]);

	const urlOf = useCallback(
		(v: RemoteView) => (ownsUrl ? remoteUrl(v.kind === 'session' ? v.sessionId : null) : undefined),
		[ownsUrl]
	);

	/** Go to a screen. `replace` when back should skip the current one. */
	const open = useCallback(
		(next: RemoteView, opts: { replace?: boolean } = {}) => {
			if (opts.replace) window.history.replaceState(stateWith(next), '', urlOf(next));
			else window.history.pushState(stateWith(next), '', urlOf(next));
			setView(next);
		},
		[urlOf]
	);

	const goHome = useCallback(() => open(HOME, { replace: true }), [open]);

	return { view, open, goHome };
}
