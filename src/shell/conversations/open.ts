// Opening conversations in the workspace, and sending one a message from a
// place that doesn't show it. No drawing, and nothing from
// `src/conversation`, so the Companion may import this module (ADR-021).

import { findLeaf, getActiveView, getLeafIdsInOrder } from '@/lib/panes/pane-reducer';
import { usePaneStore } from '@/lib/panes/pane-store';
import type { PaneId, PaneNode, PaneView } from '@/lib/panes/types';
import { sessionContinue, sessionGet } from '@/lib/tauri-cmd';
import {
	ChatWebSocketClient,
	type SessionRow,
	type SessionTerminal,
} from '@/lib/transport/chat-client';
import { reclaimSurface, useDetachedSurfaces } from '@/lib/window/detached-surfaces';
import { useTerminalStore } from '@/terminal/session-store';

import {
	conversationById,
	conversationsEnabled,
	conversationTitle,
	NEW_CONVERSATION,
	refreshConversations,
	rememberSessionKind,
	type SessionKind,
} from './store';

export function conversationSurfaceId(sessionId: string): string {
	return `conversation:${sessionId}`;
}

const conversationView = (sessionId: string): PaneView => ({ kind: 'conversation', sessionId });

/** Open a conversation in the focused pane, or go to where it already is. */
export function openConversation(sessionId: string, opts: { toSide?: boolean } = {}): void {
	const surface = conversationSurfaceId(sessionId);
	if (useDetachedSurfaces.getState().surfaceToWindow[surface]) void reclaimSurface(surface);
	const panes = usePaneStore.getState();
	const view = conversationView(sessionId);
	if (opts.toSide && panes.placeView(panes.focusedId, view, 'right')) return;
	panes.addTab(panes.focusedId, view);
}

/** The screen a session is started from. `kind` preselects how it opens;
 *  without it, the way the last one was started. */
export function openNewSession(kind?: SessionKind, paneId?: PaneId): void {
	if (kind) rememberSessionKind(kind);
	const panes = usePaneStore.getState();
	panes.addTab(paneId ?? panes.focusedId, conversationView(NEW_CONVERSATION));
}

function tabsOf(root: PaneNode, sessionId: string): { leafId: PaneId; tabIdx: number }[] {
	return getLeafIdsInOrder(root).flatMap((leafId) =>
		(findLeaf(root, leafId)?.tabs ?? []).flatMap((t, tabIdx) =>
			t.kind === 'conversation' && t.sessionId === sessionId ? [{ leafId, tabIdx }] : []
		)
	);
}

/** Turn the "New session" tab into what was started from it. If it was closed
 *  meanwhile, open that beside whatever is there now. */
export function replaceNewSession(view: PaneView): void {
	const panes = usePaneStore.getState();
	const at = tabsOf(panes.root, NEW_CONVERSATION)[0];
	if (!at) {
		panes.addTab(panes.focusedId, view);
		return;
	}
	panes.replaceTab(at.leafId, at.tabIdx, view);
}

export function conversationStarted(sessionId: string): void {
	rememberSessionKind('conversation');
	replaceNewSession(conversationView(sessionId));
	void refreshConversations();
}

/** Show the terminal a conversation is in (docs/chat/spec.md §8). The host
 *  opened it; this only gives it a tab, or goes to the one it has. */
export function showConversationTerminal(
	terminal: SessionTerminal,
	session: SessionRow,
	paneId?: PaneId
): void {
	if (!terminal.pty_id) return;
	useTerminalStore
		.getState()
		.showHosted(
			terminal.terminal_id,
			terminal.pty_id,
			{ cwd: session.cwd, cmd: [session.engine_id], conversationId: session.id },
			conversationTitle(session)
		);
	const panes = usePaneStore.getState();
	const view: PaneView = { kind: 'terminal', sessionId: terminal.terminal_id };
	panes.addTab(paneId ?? panes.focusedId, view);
}

/** Continue as a conversation what was said to Claude in a terminal that it
 *  has left. `claudeSessionId` is what its hooks reported. */
export async function continueFromTerminal(claudeSessionId: string): Promise<void> {
	const row = await sessionContinue(claudeSessionId);
	openConversation(row.id);
	void refreshConversations();
}

/** Close every tab of a conversation that no longer exists. */
export function closeConversation(sessionId: string): void {
	for (;;) {
		const panes = usePaneStore.getState();
		const at = tabsOf(panes.root, sessionId)[0];
		if (!at) break;
		panes.setTabPinned(at.leafId, at.tabIdx, false);
		panes.closeTab(at.leafId, at.tabIdx);
		// The last tab of the last pane can't close, so it goes home instead.
		const still = tabsOf(usePaneStore.getState().root, sessionId)[0];
		if (still?.leafId === at.leafId && still.tabIdx === at.tabIdx) {
			panes.replaceTab(at.leafId, at.tabIdx, { kind: 'route', path: '/' });
		}
	}
	// Not something to reopen: there is nothing there.
	usePaneStore.setState((s) => ({
		closedHistory: s.closedHistory.filter(
			(v) => !(v.kind === 'conversation' && v.sessionId === sessionId)
		),
	}));
	void refreshConversations();
}

/** Show a file beside the pane `paneId`: in a neighbour that already shows
 *  files, else in any neighbour, else in a new split. */
export function openFileBeside(paneId: PaneId, path: string): void {
	const panes = usePaneStore.getState();
	const view: PaneView = { kind: 'artifact', path };
	const ids = getLeafIdsInOrder(panes.root);
	const at = ids.indexOf(paneId);
	// The next pane first, then the one before, then the rest.
	const others = [...ids.slice(at + 1), ...ids.slice(0, Math.max(at, 0)).reverse()];
	const shows = (id: PaneId) => {
		const leaf = findLeaf(panes.root, id);
		return leaf ? getActiveView(leaf)?.kind === 'artifact' : false;
	};
	const target = others.find(shows) ?? others[0];
	if (target) panes.placeView(target, view, 'append');
	else if (!panes.placeView(paneId, view, 'right')) panes.addTab(paneId, view);
}

/** Whether a run id is a conversation. */
export async function isConversation(runId: string): Promise<boolean> {
	if (!conversationsEnabled()) return false;
	if (conversationById(runId)) return true;
	try {
		return Boolean(await sessionGet(runId));
	} catch {
		return false;
	}
}

/** Open a run if it is a conversation. `false`: it isn't, so show it the way
 *  runs are shown. */
export async function openRunConversation(runId: string): Promise<boolean> {
	if (!(await isConversation(runId))) return false;
	openConversation(runId);
	return true;
}

const SEND_TIMEOUT_MS = 15_000;

/** Send a message to a conversation that isn't on screen. Settles when the
 *  server has taken it, never with a reply. */
export function sendToConversation(sessionId: string, text: string): Promise<void> {
	return new Promise((resolve, reject) => {
		let done = false;
		const finish = (error?: string) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			client.disconnect();
			if (error) reject(new Error(error));
			else resolve();
		};
		const clientId = crypto.randomUUID();
		const client = new ChatWebSocketClient(
			sessionId,
			(m) => {
				if (m.type === 'ack' && m.client_id === clientId) finish();
				else if (m.type === 'error' && (m.client_id === clientId || !m.re)) {
					finish(m.message ?? 'The message was refused.');
				}
			},
			(s) => {
				if (s.state === 'disconnected') finish('That conversation is not available.');
			}
		);
		const timer = setTimeout(
			() => finish("Can't reach the conversation. The message was not sent."),
			SEND_TIMEOUT_MS
		);
		client.connect();
		client.sendPrompt(text, [], clientId);
	});
}
