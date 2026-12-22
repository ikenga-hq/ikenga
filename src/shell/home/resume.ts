// Picking a session up again, from Home or from search.

import { openSessionInPane, resumeSeat } from '@/shell/companion/seat-actions';
import { useTerminalStore } from '@/terminal/session-store';
import type { PastSession } from './home-data';

/** Resumes it and opens its terminal in the focused pane. */
export async function resumePast(past: PastSession): Promise<string | null> {
	let terminalId: string | null;
	if ('seat' in past.resume) {
		terminalId = await resumeSeat(past.resume.seat);
	} else {
		terminalId = past.resume.terminalId;
		useTerminalStore.getState().resumeConversation(terminalId);
	}
	if (terminalId) openSessionInPane(terminalId);
	return terminalId;
}
