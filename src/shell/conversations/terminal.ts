// The terminal a conversation is in, as a tab. Apart from `open.ts`, which
// light modules import, because this needs the terminal store.

import { usePaneStore } from '@/lib/panes/pane-store';
import type { PaneId } from '@/lib/panes/types';
import type { SessionRow, SessionTerminal } from '@/lib/transport/chat-client';
import { useTerminalStore } from '@/terminal/session-store';

import { conversationTitle } from './store';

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
			`${conversationTitle(session)} (terminal)`
		);
	const panes = usePaneStore.getState();
	panes.addTab(paneId ?? panes.focusedId, {
		kind: 'terminal',
		sessionId: terminal.terminal_id,
	});
}
