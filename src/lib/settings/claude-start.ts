// How Claude Code starts (Settings › Engines): the model, the effort and the mode of
// conversations and terminals started from now on. The person's own settings: no project's
// file has a say, because the most careful of them can be switched off here.
//
// The modes have Claude Code's own names in the file. A conversation's host has others
// (`src/conversation/modes.ts`), which `hostMode` gives.

import { findModel } from '@/lib/model-catalog';
import type { SettingsEngines } from './types';

export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];

/** For people. Codex has the same words for them. */
export const EFFORT_NAMES: Record<string, string> = {
	low: 'Low',
	medium: 'Medium',
	high: 'High',
	xhigh: 'Extra high',
	max: 'Max',
} satisfies Record<ClaudeEffort, string>;

/** The modes that still ask, or still check, something. */
export const CLAUDE_MODES = ['default', 'acceptEdits', 'auto', 'plan'] as const;
export type ClaudeMode = (typeof CLAUDE_MODES)[number];

export const CLAUDE_SKIP = 'bypassPermissions';

export interface ClaudeStart {
	/** A model's id, or `null` for Ikenga's own pick. */
	model: string | null;
	effort: ClaudeEffort | null;
	conversationMode: ClaudeMode | typeof CLAUDE_SKIP;
	/** `null`: as Claude's own settings say. Not looked at while `terminalsAsk` is false. */
	terminalMode: ClaudeMode | null;
	terminalsAsk: boolean;
}

const oneOf = <T extends string>(all: readonly T[], v: unknown): T | null =>
	all.find((x) => x === v) ?? null;

/** What a settings file says. Anything missing or odd is as if it wasn't set. */
export function claudeStartOf(engines: Partial<SettingsEngines> | undefined): ClaudeStart {
	const model = typeof engines?.claudeModel === 'string' ? engines.claudeModel : '';
	return {
		model: model ? (findModel(model)?.id ?? model) : null,
		effort: oneOf(CLAUDE_EFFORTS, engines?.claudeEffort),
		conversationMode:
			oneOf([...CLAUDE_MODES, CLAUDE_SKIP], engines?.claudeConversationMode) ?? 'default',
		terminalMode: oneOf(CLAUDE_MODES, engines?.claudeTerminalMode),
		terminalsAsk: engines?.claudeTerminalsAsk === true,
	};
}

const HOST: Record<string, string> = { acceptEdits: 'auto', auto: 'autoReview' };

/** A mode by the name a conversation's host has for it. */
export const hostMode = (mode: string): string => HOST[mode] ?? mode;
