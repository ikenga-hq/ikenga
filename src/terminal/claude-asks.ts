// How Claude terminals start: whether they ask before they run commands and change files,
// in which mode, with which model and effort. The person's own settings (Settings ›
// Engines), read at each start.
//
// One that asks only goes without the flag that skips every question. Claude then goes by
// its own settings and rules, and Ikenga adds no more than the mode, if one is chosen.
//
// No project's file can set it, and nobody a project is shared with sees it. The switch
// is `personOnly`, so an agent can't press it. That is no lock: an agent that runs without
// asking can write the settings file itself.

import { useQuery } from '@tanstack/react-query';
import { type ClaudeStart, claudeStartOf } from '@/lib/settings/claude-start';
import { settingsReadFile } from '@/lib/tauri-cmd';
import { currentShare } from '@/lib/transport';

export const CLAUDE_ASKS_KEY = ['settings', 'file', 'personal', 'claude-asks'] as const;

async function read(): Promise<ClaudeStart> {
	// Of the Owner's settings a share is told nothing.
	if (currentShare() !== null) throw new Error('not in a share');
	const file = await settingsReadFile('personal', null);
	if (!file) throw new Error('no settings');
	return claudeStartOf(file.effective.engines);
}

/** For a start. When it can't be read, it asks, and the rest is as if nothing was set:
 *  better a question too many. */
export async function claudeTerminalStart(): Promise<ClaudeStart> {
	try {
		return await read();
	} catch (e) {
		console.warn('[terminal] how Claude terminals start could not be read; it asks first', e);
		return { ...claudeStartOf(undefined), terminalsAsk: true };
	}
}

/** For what is said about a start to come. `undefined`: not known. */
export function useClaudeTerminalsAsk() {
	return useQuery({
		queryKey: CLAUDE_ASKS_KEY,
		queryFn: async () => (await read()).terminalsAsk,
		retry: false,
	});
}

const CLAUDE_START_KEY = ['settings', 'file', 'personal', 'claude-start'] as const;

/** For the settings page. */
export function useClaudeStart() {
	return useQuery({ queryKey: CLAUDE_START_KEY, queryFn: read, retry: false });
}
