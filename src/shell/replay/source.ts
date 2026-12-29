// Where the steps come from: the record Claude Code keeps of a session, or the log Ikenga keeps of
// a conversation. The window is the same for both.

import {
	conversationReplayAfter,
	conversationReplayPage,
	conversationReplaySearch,
	conversationReplayStep,
	type ReplayAfter,
	type ReplayAgent,
	type ReplayDetail,
	type ReplayInWsl,
	type ReplayPage,
	sessionReplayAfter,
	sessionReplayCost,
	sessionReplayPage,
	sessionReplaySearch,
	sessionReplayStep,
} from '@/lib/tauri-cmd';

/** A step, by where it begins and where the last of it is. */
export interface StepAt {
	off: number;
	part: number;
	result: number | null;
}

export interface Source {
	/** One and the same as long as this is. */
	key: string;
	kind: 'record' | 'log';
	/** The log has what everybody did: of this agent only, by the call that began it. */
	agent?: string | null;
	/** Asking it can start WSL: `null` where it can't. */
	wsl: ReplayInWsl | null;
	page: (from: number) => Promise<ReplayPage>;
	step: (at: StepAt, from?: number) => Promise<ReplayDetail>;
	/** The files as an edit left them. */
	after: (at: StepAt) => Promise<ReplayAfter[]>;
	/** What it has cost, where the steps don't say. `null`: not known. */
	cost?: () => Promise<number | null>;
	search: (text: string, from: number) => Promise<{ lines: number[]; next: number; size: number }>;
}

export const recordOf = (
	session: string,
	wsl: ReplayInWsl | null = null,
	agent: ReplayAgent | null = null
): Source => ({
	key: `record ${session}${agent ? ` agent ${agent.call}` : ''}`,
	kind: 'record',
	wsl,
	page: (from) => sessionReplayPage(session, from, wsl, agent),
	step: (at, from = 0) => sessionReplayStep(session, at, from, wsl, agent),
	after: ({ off, part, result }) =>
		result === null
			? Promise.resolve([])
			: sessionReplayAfter(session, { off, part, result }, wsl, agent),
	...(!agent && { cost: () => sessionReplayCost(session) }),
	search: (text, from) => sessionReplaySearch(session, text, from, wsl, agent),
});

export const logOf = (conversation: string, agent: string | null = null): Source => ({
	key: `log ${conversation}${agent ? ` agent ${agent}` : ''}`,
	agent,
	kind: 'log',
	wsl: null,
	page: (from) => conversationReplayPage(conversation, from),
	step: (at, from = 0) => conversationReplayStep(conversation, at, from),
	after: ({ off }) => conversationReplayAfter(conversation, off),
	search: (text, from) => conversationReplaySearch(conversation, text, from),
});
