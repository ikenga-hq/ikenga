// Resuming a past session: in the tab that has it, else in a new terminal in its folder.

import { leadsAway } from '@/lib/paths/spelling';
import { useShellStore } from '@/lib/shell/shell-store';
import { type PastSession, pastSessionTouched } from '@/lib/tauri-cmd';
import { openSessionInPane } from '@/shell/companion/seat-actions';
import { type AgentWrapOpts, buildClaudeWrappedCmd } from '@/terminal/claude-wrap';
import {
	canResumeTab,
	isPutAway,
	makeTerminalId,
	type TerminalTab,
	useTerminalStore,
} from '@/terminal/session-store';

import type { Item } from './model';

type Ids = Pick<TerminalTab, 'claudeSessionId' | 'lastClaudeSessionId' | 'claudeRecord'>;
/** What a terminal has, or had last. */
const sessionOf = (t: Ids) =>
	t.claudeSessionId ?? t.claudeRecord?.session ?? t.lastClaudeSessionId ?? null;

/** The tab in which a session is, by session. A running one before one that is over. */
export function tabsBySession(tabs: readonly TerminalTab[]): ReadonlyMap<string, TerminalTab> {
	const all = new Map<string, TerminalTab>();
	for (const t of tabs) {
		const id = sessionOf(t);
		if (!id || isPutAway(t)) continue;
		if (!all.has(id) || t.status === 'running') all.set(id, t);
	}
	return all;
}

/** Whether Claude is in it just now, and not only its shell. */
export const isOpen = (t: TerminalTab | undefined): boolean =>
	t !== undefined &&
	t.status !== 'exited' &&
	t.status !== 'error' &&
	(Boolean(t.claudeSessionId) || (t.claudeRecord !== undefined && !t.claudeRecord.ended));

/** Why it can't be resumed, or `null`. */
export function whyNot(item: Item, record: PastSession): string | null {
	if (!record.folder) return 'Claude’s record doesn’t say in which folder it was.';
	if (record.there === false) return `Its folder isn’t there any more: ${item.folder}`;
	const away = record.away || (item.path !== null && leadsAway(item.path, 'C:\\'));
	if (away && item.project === null) {
		return 'Its folder is on another computer. Add it as a project to resume it there.';
	}
	return null;
}

/** Claude writes to its record with everything it does, so one that is quiet this long is over or
 *  waits for somebody. */
const QUIET_MS = 10 * 60_000;

/** Whether Claude may be in it somewhere else: in another program, where nobody tells Ikenga. */
export function maybeElsewhere(
	record: Pick<PastSession, 'session' | 'touched'>,
	tabs: readonly TerminalTab[],
	now: number
): boolean {
	if (record.touched === null || now - record.touched > QUIET_MS) return false;
	// One that was in a terminal here is over when that says so.
	return !tabs.some((t) => sessionOf(t) === record.session);
}

/** The same as it is now, not as it was when the list was read. */
export async function isMaybeElsewhere(record: PastSession): Promise<boolean> {
	const touched = await pastSessionTouched(record.session, record.wsl).catch(() => null);
	const { tabs } = useTerminalStore.getState();
	return maybeElsewhere(
		{ session: record.session, touched: touched ?? record.touched },
		tabs,
		Date.now()
	);
}

export function resumePast(item: Item, record: PastSession): void {
	const tab = tabsBySession(useTerminalStore.getState().tabs).get(record.session);
	// Where Claude is over and its shell still runs, that shell stays as it is.
	const over = tab !== undefined && (tab.status === 'exited' || tab.status === 'error');
	if (tab && over && canResumeTab(tab)) {
		useTerminalStore.getState().resumeConversation(tab.id);
	}
	if (tab && (over || isOpen(tab))) {
		openSessionInPane(tab.id);
		return;
	}
	if (whyNot(item, record) !== null) return;
	const id = makeTerminalId();
	const wrap: AgentWrapOpts = {
		// No role, so no model is named: Claude goes on with the one the session had.
		engine: 'claude',
		terminalId: id,
		resumeSessionId: null,
		// As it is spelled inside, so WSL needs no other name for it.
		...(record.wsl && {
			shellTarget: 'wsl' as const,
			wslDistro: record.wsl.distro,
			cwd: record.folder,
		}),
	};
	const { add, setClaudeSessionId } = useTerminalStore.getState();
	const cwd = item.path ?? homeOfActive();
	add({ cwd, cmd: buildClaudeWrappedCmd(wrap), wrap }, item.name.slice(0, 60), id);
	// What it starts with: `--resume <session>`.
	setClaudeSessionId(id, record.session);
	openSessionInPane(id);
}

/** For a program of Windows that goes into WSL: any folder that is there. */
function homeOfActive(): string {
	const { projects, activeProjectId } = useShellStore.getState();
	return projects.find((p) => p.id === activeProjectId)?.root_path ?? 'C:\\';
}
