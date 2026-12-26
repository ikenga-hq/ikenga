// What Replay needs to know of a terminal.

import { isWindows } from '@/lib/platform';
import { isWslTab, wslTabDistro } from '@/lib/wsl-health/tabs';
import { toWslPath } from '@/terminal/claude-wrap';
import type { TerminalTab } from '@/terminal/session-store';

import type { ReplayProps } from './replay';

/** `null`: it isn't one of Claude's. Which session, and where its record is, is only what Claude's
 *  own hooks said; never a guess by the folder, and nothing here asks WSL. */
export function replayOf(
	tab: TerminalTab | undefined,
	onWindows = isWindows
): Pick<ReplayProps, 'sessionId' | 'cwd' | 'live' | 'wsl' | 'unsure'> | null {
	if (!tab) return null;
	const { wrap } = tab.spec;
	const { claudeRecord: record } = tab;
	const sessionId = tab.claudeSessionId ?? record?.session ?? tab.lastClaudeSessionId ?? null;
	if (wrap ? (wrap.engine ?? 'claude') !== 'claude' : sessionId === null) return null;
	const said = record?.session === sessionId ? record : undefined;
	const inWsl = said ? said.wsl : isWslTab(tab);
	const cwd = said?.cwd ?? tab.spec.cwd ?? null;
	const tabDistro = isWslTab(tab) ? wslTabDistro(tab) : 'default';
	return {
		sessionId,
		cwd: cwd && inWsl ? toWslPath(cwd) : cwd,
		live:
			tab.status === 'running' &&
			Boolean(tab.claudeSessionId || (said ? !said.ended : wrap && !sessionId)),
		wsl: !inWsl
			? null
			: said
				? {
						// The terminal was started in that one, or in the one that is the default.
						distro: said.distro ?? (tabDistro === 'default' ? null : tabDistro),
						record: said.path,
					}
				: 'unknown',
		unsure: onWindows && !said,
	};
}
