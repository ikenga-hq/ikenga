// Starting the first session, and the terminal an engine signs in through.
// Both use the terminals the rest of the app uses, so the session is an
// ordinary one from its first second.

import { whenLayoutRestored } from '@/lib/panes/layout-restored';
import { usePaneStore } from '@/lib/panes/pane-store';
import type { PaneView } from '@/lib/panes/types';
import { AGENT_WSL_DISTRO_KEY } from '@/lib/shell-profiles';
import { type DetectedAgent, settingsGet } from '@/lib/tauri-cmd';
import { type AgentWrapOpts, buildAgentWrappedCmd, buildEngineCmd } from '@/terminal/claude-wrap';
import { disposePty } from '@/terminal/pty-registry';
import {
	makeTerminalId,
	openTabPty,
	type TerminalTab,
	useTerminalStore,
} from '@/terminal/session-store';

import { ENGINES } from './engines';

const RESTORE_WAIT_MS = 5_000;

function within(work: Promise<unknown>, ms: number): Promise<unknown> {
	return Promise.race([work, new Promise((resolve) => setTimeout(resolve, ms))]);
}

/** The workspace normally reads the saved terminals, and that replaces the
 *  list. It isn't on screen here, so read them first or ours would be lost. */
async function savedTerminalsFirst(): Promise<void> {
	const store = useTerminalStore.getState();
	if (!store.rehydrated) await within(store.rehydrateFromDb(), 2_000);
}

async function wslDistro(agent: Pick<DetectedAgent, 'executable_path'>): Promise<string | null> {
	if (!agent.executable_path.endsWith(' (WSL)')) return null;
	try {
		return await settingsGet(AGENT_WSL_DISTRO_KEY);
	} catch (err) {
		console.warn('[first-run] could not read the WSL distro setting; using the default', err);
		return null;
	}
}

export function closeTerminal(id: string): void {
	disposePty(id);
	useTerminalStore.getState().remove(id);
}

/** Resolves to the terminal the engine's own sign-in runs in. */
export async function openSignIn(agent: DetectedAgent, cwd: string): Promise<string> {
	await savedTerminalsFirst();
	const args = ENGINES.find((e) => e.id === agent.id)?.signIn ?? [];
	const cmd = buildEngineCmd(agent.executable_path, args, { wslDistro: await wslDistro(agent) });
	return useTerminalStore.getState().add({ cwd, cmd }, `Sign in to ${agent.display}`);
}

/**
 * Start the engine in the project's folder, with the instruction as its first
 * turn when it takes one. Resolves to the terminal once the program is
 * running; a start that fails leaves nothing behind and says why.
 */
export async function startFirstSession(
	agent: DetectedAgent,
	cwd: string,
	instruction: string
): Promise<string> {
	await savedTerminalsFirst();
	const id = makeTerminalId();
	const starts = ENGINES.find((e) => e.id === agent.id)?.starts;
	const store = useTerminalStore.getState();
	if (starts) {
		const wrap: AgentWrapOpts = {
			engine: starts,
			cwd,
			prompt: instruction.trim() || null,
			role: 'pane',
			terminalId: id,
			resumeSessionId: null,
		};
		store.add({ cwd, cmd: buildAgentWrappedCmd(wrap), wrap }, starts, id);
	} else {
		const cmd = buildEngineCmd(agent.executable_path, [], {
			wslDistro: await wslDistro(agent),
			cwd,
		});
		store.add({ cwd, cmd }, agent.display, id);
	}
	const tab = useTerminalStore.getState().tabs.find((t) => t.id === id) as TerminalTab;
	try {
		await openTabPty(tab);
	} catch (err) {
		closeTerminal(id);
		throw err;
	}
	// Sent once: a terminal started again later must not repeat it.
	useTerminalStore.setState((s) => ({
		tabs: s.tabs.map((t) =>
			t.id === id && t.spec.wrap
				? { ...t, spec: { ...t.spec, wrap: { ...t.spec.wrap, prompt: null } } }
				: t
		),
	}));
	return id;
}

/** Show `view` once the workspace has put its saved layout back: anything
 *  opened before that is replaced by it. */
export async function openInWorkspace(view: PaneView): Promise<void> {
	await whenLayoutRestored(RESTORE_WAIT_MS);
	const panes = usePaneStore.getState();
	panes.addTab(panes.focusedId, view);
}
