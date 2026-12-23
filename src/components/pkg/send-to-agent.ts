// Resolving where `host.sendToActiveSession` may type, by what is actually
// RUNNING in each terminal — not by which tab is focused. A package handing a
// prompt to "the active session" must never have it typed into a plain shell
// (where it would run as a command) or submitted to the wrong agent. So the
// target is chosen from the live foreground process of each PTY, read again
// right before the write.
//
// An agent Ikenga can READ — Claude, Codex, Gemini, OpenCode — can be typed
// into safely (the shared `terminal_say` path, which presses Enter only once the
// line stands alone and nothing is being asked). An agent whose asking-state
// can't be told (cursor-agent and the like) or a plain shell is never a target:
// the dialog offers Copy for those. The Rust `pkg_send_to_agent` re-reads the
// live terminal and is the authoritative gate; this list is the picker's filter.

import { ptyForegroundSnapshot } from '@/lib/tauri-cmd';
import { useTerminalStore } from '@/terminal/session-store';

/** A terminal we could type a prompt into. */
export interface AgentTarget {
	/** Terminal tab id (the thread id reported back — never a claude session id). */
	sessionId: string;
	/** Live PTY id to write to. */
	ptyId: string;
	/** Tab title, for the picker. */
	title: string;
	/** Foreground basename at resolve time (e.g. "claude"). Audit/debug. */
	foreground: string;
}

/** Agent CLIs Ikenga can read, by foreground basename — the ones it can type
 *  into safely. Kept in step with `terminal_say`'s Known agents (Rust side). */
const READABLE_AGENTS = ['claude', 'codex', 'gemini', 'opencode'];

/** Agents we recognise but can't read (their asking-state can't be told), so
 *  they get Copy, not typing — named so the dialog can explain the gap. */
const UNREADABLE_AGENTS = ['cursor-agent', 'cursor', 'antigravity', 'agy', 'pi', 'amp', 'aider'];

function isReadableAgent(name: string): boolean {
	return READABLE_AGENTS.some((a) => name.startsWith(a));
}

/**
 * Every terminal whose live foreground is a readable agent, as a safe-to-type
 * target. `preferredSessionId` (usually the focused terminal) is listed first
 * so the dialog defaults to the terminal the person is looking at.
 */
export async function readableAgentTargets(
	preferredSessionId?: string | null
): Promise<AgentTarget[]> {
	let snapshot: Record<string, { name: string }>;
	try {
		snapshot = await ptyForegroundSnapshot();
	} catch {
		return [];
	}
	const tabs = useTerminalStore.getState().tabs;
	const targets: AgentTarget[] = [];
	for (const tab of tabs) {
		if (!tab.ptyId) continue;
		const fg = snapshot[tab.ptyId];
		if (!fg || !isReadableAgent(fg.name)) continue;
		targets.push({ sessionId: tab.id, ptyId: tab.ptyId, title: tab.title, foreground: fg.name });
	}
	targets.sort((a, b) => {
		if (a.sessionId === preferredSessionId) return -1;
		if (b.sessionId === preferredSessionId) return 1;
		return 0;
	});
	return targets;
}

/**
 * Re-read one PTY's foreground and confirm it is still a readable agent. Called
 * right before the write, so a terminal that stopped being an agent between the
 * dialog and the keystroke is not typed into. (The Rust side re-checks too.)
 */
export async function stillReadableAgent(ptyId: string): Promise<boolean> {
	try {
		const snapshot = await ptyForegroundSnapshot();
		const fg = snapshot[ptyId];
		return !!fg && isReadableAgent(fg.name);
	} catch {
		return false;
	}
}

/**
 * When there is no readable target, name the unreadable agent the person is
 * looking at (if any), so the dialog can say that agent can't receive a prompt
 * here and offer Copy rather than a bare "nothing running". Returns null for a
 * shell or an empty terminal.
 */
export async function blockedAgentName(preferredSessionId?: string | null): Promise<string | null> {
	let snapshot: Record<string, { name: string }>;
	try {
		snapshot = await ptyForegroundSnapshot();
	} catch {
		return null;
	}
	const tabs = useTerminalStore.getState().tabs;
	const ordered = preferredSessionId
		? [...tabs].sort((a, b) =>
				a.id === preferredSessionId ? -1 : b.id === preferredSessionId ? 1 : 0
			)
		: tabs;
	for (const tab of ordered) {
		if (!tab.ptyId) continue;
		const name = snapshot[tab.ptyId]?.name;
		if (name && UNREADABLE_AGENTS.some((a) => name.startsWith(a))) return name;
	}
	return null;
}
