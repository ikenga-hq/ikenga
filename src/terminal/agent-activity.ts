// What each terminal's agent is doing right now, from the same hook events
// the terminal store reads (`applyAgentHook`). Its own store, because it
// changes with every tool call and the tab list must not re-render that often.
//
// Only what the hooks report: an engine that sends none (Codex today), or an
// agent that was already running when the app opened, has no entry. "Unknown"
// is an answer too — a surface says "open", never "working".

import { create } from 'zustand';

export interface AgentActivity {
	/** `ended`: the agent left but its terminal is still open (a shell). */
	state: 'working' | 'idle' | 'ended';
	/** When this state began: the turn's start, or when it stopped. */
	since: number;
	/** The last event heard. An interrupted turn sends no `Stop`, so silence
	 *  is the only sign that one is over. */
	heardAt: number;
	/** The tool it is in now. */
	tool: string | null;
}

export const useAgentActivityStore = create<{ byTerminal: Record<string, AgentActivity> }>(() => ({
	byTerminal: {},
}));

const STARTS_WORK = new Set([
	'UserPromptSubmit',
	'PreToolUse',
	'PostToolUse',
	'PostToolUseFailure',
]);

/** One hook event, applied to what was known before it. Pure. */
export function nextActivity(
	before: AgentActivity | undefined,
	event: string,
	tool: string | null,
	now: number
): AgentActivity | undefined {
	if (event === 'SessionEnd') return { state: 'ended', since: now, heardAt: now, tool: null };
	if (event === 'Stop' || event === 'SessionStart') {
		return { state: 'idle', since: now, heardAt: now, tool: null };
	}
	if (!STARTS_WORK.has(event)) return before;
	const newTurn = event === 'UserPromptSubmit' || before?.state !== 'working';
	return {
		state: 'working',
		since: newTurn ? now : before.since,
		heardAt: now,
		tool: event === 'PreToolUse' ? tool : null,
	};
}

export function recordActivity(terminalId: string, event: string, tool: string | null): void {
	const { byTerminal } = useAgentActivityStore.getState();
	const before = byTerminal[terminalId];
	const next = nextActivity(before, event, tool, Date.now());
	if (next === before || !next) return;
	useAgentActivityStore.setState({ byTerminal: { ...byTerminal, [terminalId]: next } });
}

/** The terminal's process ended or is starting again: nothing is known. */
export function forgetActivity(terminalId: string): void {
	const { [terminalId]: gone, ...rest } = useAgentActivityStore.getState().byTerminal;
	if (gone) useAgentActivityStore.setState({ byTerminal: rest });
}
