// Where the steps come from: the record Claude Code keeps of a session, or the log Ikenga keeps of
// a conversation. The window is the same for both.

import {
	conversationReplayPage,
	conversationReplaySearch,
	conversationReplayStep,
	type ReplayDetail,
	type ReplayInWsl,
	type ReplayPage,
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
	/** Asking it can start WSL: `null` where it can't. */
	wsl: ReplayInWsl | null;
	page: (from: number) => Promise<ReplayPage>;
	step: (at: StepAt, from?: number) => Promise<ReplayDetail>;
	search: (text: string, from: number) => Promise<{ lines: number[]; next: number; size: number }>;
}

export const recordOf = (session: string, wsl: ReplayInWsl | null = null): Source => ({
	key: `record ${session}`,
	kind: 'record',
	wsl,
	page: (from) => sessionReplayPage(session, from, wsl),
	step: (at, from = 0) => sessionReplayStep(session, at, from, wsl),
	search: (text, from) => sessionReplaySearch(session, text, from, wsl),
});

export const logOf = (conversation: string): Source => ({
	key: `log ${conversation}`,
	kind: 'log',
	wsl: null,
	page: (from) => conversationReplayPage(conversation, from),
	step: (at, from = 0) => conversationReplayStep(conversation, at, from),
	search: (text, from) => conversationReplaySearch(conversation, text, from),
});
