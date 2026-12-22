// What choosing a result does.

import { getLeafIdsInOrder } from '@/lib/panes/pane-reducer';
import { usePaneStore } from '@/lib/panes/pane-store';
import { MAX_LEAVES, type PaneView } from '@/lib/panes/types';
import { useShellStore } from '@/lib/shell/shell-store';
import { fsKind } from '@/lib/tauri-cmd';
import { toast } from '@/lib/toast';
import { currentDispatchContext, resolveTarget } from '@/shell/companion/resolve-target';
import { mountTerminalAt, openSessionInPane } from '@/shell/companion/seat-actions';
import { chiEngineForWrap } from '@/shell/companion/seat-model';
import type { AgentEngineKind } from '@/terminal/claude-wrap';
import { createClaudeTerminalSession } from '@/terminal/single-terminal';

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function openHere(view: PaneView): void {
	const { focusedId, addTab } = usePaneStore.getState();
	addTab(focusedId, view);
}

const noRoom = () =>
	toast({ label: 'No room for another pane, so it opened in this one.', variant: 'notice' });

export function openBeside(view: PaneView): void {
	const { focusedId, placeView } = usePaneStore.getState();
	if (placeView(focusedId, view, 'right')) return;
	openHere(view);
	noRoom();
}

/** A terminal shows in one place, so one already in a pane moves. */
export function openSessionBeside(terminalId: string): void {
	const { root, focusedId } = usePaneStore.getState();
	const full = getLeafIdsInOrder(root).length >= MAX_LEAVES;
	if (!full) mountTerminalAt(terminalId, focusedId, 'right', null);
	openSessionInPane(terminalId);
	if (full) noRoom();
}

/** A file opens; a folder is shown in the sidebar's Files. */
export async function openPath(path: string, beside: boolean): Promise<void> {
	// Not knowing is no reason to refuse: the viewer says what is wrong.
	const kind = await fsKind(path).catch(() => 'file' as const);
	if (kind === 'dir') {
		const shell = useShellStore.getState();
		shell.setActiveMode('project');
		shell.setSidebarCollapsed(false);
		// Files listens only while it is on screen; give it a moment to mount.
		setTimeout(() => usePaneStore.getState().revealPath(path), 50);
		return;
	}
	const view: PaneView = { kind: 'artifact', path };
	if (beside) openBeside(view);
	else openHere(view);
}

const TERMINAL_ENGINES: readonly AgentEngineKind[] = ['claude', 'codex', 'antigravity', 'gemini'];

/** Starts the default agent on `text`, in a terminal here. One that can't run
 *  in a terminal starts in the background instead, and says where to look. */
export async function startSession(text: string): Promise<void> {
	// The setting holds either an engine or the package that brings it.
	const chosen = useShellStore.getState().defaultEngineId?.replace(/^com\.ikenga\.engine-/, '');
	const engine = chosen
		? TERMINAL_ENGINES.find((e) => (chiEngineForWrap(e) ?? e) === chosen)
		: 'claude';
	try {
		if (engine) {
			// A leading dash would be read as an option, not as words.
			const prompt = text.startsWith('-') ? ` ${text}` : text;
			const sessionId = createClaudeTerminalSession({ engine, prompt }, engine);
			openHere({ kind: 'terminal', sessionId });
			return;
		}
		await resolveTarget({ kind: 'new', engine_id: null }).send(text, currentDispatchContext());
		toast({
			label: 'Started in the background',
			action: {
				label: 'See it',
				run: () => usePaneStore.getState().navigateFocused('/automations?view=runs'),
			},
		});
	} catch (e) {
		toast({ label: `Couldn't start a session: ${errorText(e)}`, variant: 'error' });
	}
}
