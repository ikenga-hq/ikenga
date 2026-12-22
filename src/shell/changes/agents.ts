// The two things the Changes tab says to a session: stop, and fix this.

import type { ChangesView, ChangeWho } from '@/lib/tauri-cmd';
import { ptyWrite } from '@/lib/tauri-cmd';
import { toast } from '@/lib/toast';
import { resolveTarget } from '@/shell/companion/resolve-target';
import { openSessionInPane } from '@/shell/companion/seat-actions';
import { getPty } from '@/terminal/pty-registry';
import { useTerminalStore } from '@/terminal/session-store';
import { splitPath, tickedFiles } from './model';
import { errorText, type WhoLooks } from './use-changes';

/** How long an interrupted session gets to finish the write it is in. */
const SETTLE_MS = 800;

/** Escape, which ends a turn and keeps the conversation. */
export async function interrupt(terminalId: string): Promise<void> {
	const tab = useTerminalStore.getState().tabs.find((t) => t.id === terminalId);
	const pty = getPty(terminalId);
	try {
		if (pty) await pty.write('\x1b');
		else if (tab?.ptyId) await ptyWrite(tab.ptyId, '\x1b');
		else return;
	} catch {
		// It ended by itself.
		return;
	}
	await new Promise((r) => setTimeout(r, SETTLE_MS));
}

/** The session to ask about a failed check: the one whose file the output
 *  names, else the one with most of what was ticked. Only if it is open and
 *  isn't waiting on an answer. */
export function whoToAsk(
	view: ChangesView,
	who: WhoLooks,
	output: string
): { id: string; name: string } | null {
	const n = new Map<string, { who: ChangeWho; weight: number }>();
	for (const f of tickedFiles(view)) {
		const named = output.includes(splitPath(f.path)[1]) ? 1000 : 1;
		const by = new Map(f.parts.flatMap((p) => p.who).map((w) => [w.id, w]));
		for (const w of by.values()) {
			n.set(w.id, { who: w, weight: (n.get(w.id)?.weight ?? 0) + named });
		}
	}
	const [first] = [...n.values()].sort((a, b) => b.weight - a.weight);
	// Text sent while it asks for permission would answer the question.
	if (!first || !who.live(first.who.id) || who.mark([first.who]) === 'waiting') return null;
	return { id: first.who.id, name: who.nameOf([first.who]) };
}

const TOLD = 600;

/** One line: a line break would send it half finished. */
export function fixText(output: string): string {
	const said = output.replace(/\s+/g, ' ').trim();
	const tail = said.length > TOLD ? `…${said.slice(-TOLD)}` : said;
	return `My commit was stopped by this project's own check. Please fix what it reports, and don't commit. It said: ${tail}`;
}

export async function askToFix(to: { id: string; name: string }, output: string): Promise<void> {
	try {
		await resolveTarget({ kind: 'session', session_id: to.id }).send(fixText(output));
		toast({
			label: `Asked ${to.name} to fix it`,
			action: { label: 'Open', run: () => openSessionInPane(to.id) },
		});
	} catch (e) {
		toast({ label: `Couldn’t ask ${to.name}: ${errorText(e)}`, variant: 'error' });
	}
}
