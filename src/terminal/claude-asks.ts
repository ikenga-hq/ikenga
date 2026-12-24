// Whether Claude terminals ask before they run commands and change files: the person's
// own setting (Settings › Terminal), read at each start.
//
// "Asks first" only leaves out the flag that skips every question. Claude then goes by its
// own settings and rules, and Ikenga adds none.
//
// No project's file can set it, and nobody a project is shared with sees it. The switch
// is `personOnly`, so an agent can't press it. That is no lock: an agent that runs without
// asking can write the settings file itself.

import { useQuery } from '@tanstack/react-query';
import { settingsReadFile } from '@/lib/tauri-cmd';
import { currentShare } from '@/lib/transport';

export const CLAUDE_ASKS_KEY = ['settings', 'file', 'personal', 'claude-asks'] as const;

async function read(): Promise<boolean> {
	// Of the Owner's settings a share is told nothing.
	if (currentShare() !== null) throw new Error('not in a share');
	const file = await settingsReadFile('personal', null);
	if (!file) throw new Error('no settings');
	return file.effective.engines.claudeTerminalsAsk === true;
}

/** For a start. When it can't be read, it asks: better a question too many. */
export async function claudeTerminalsAsk(): Promise<boolean> {
	try {
		return await read();
	} catch (e) {
		console.warn('[terminal] how Claude terminals start could not be read; it asks first', e);
		return true;
	}
}

/** For what is said about a start to come. `undefined`: not known. */
export function useClaudeTerminalsAsk() {
	return useQuery({ queryKey: CLAUDE_ASKS_KEY, queryFn: read, retry: false });
}
