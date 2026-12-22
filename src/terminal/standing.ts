// What a terminal is doing, as far as closing it is concerned.
//
// One rule holds it together: when it can't be told, it is taken to be busy.

import { ptyTerminalList, type TerminalDescriptor } from '@/lib/tauri-cmd';
import { getHomeSync } from '@/lib/home';
import { daemonCall } from './pty-bridge';
import type { TerminalTab } from './session-store';
import { formatTerminalTitle } from './terminal-title';

export interface Listed {
	list: TerminalDescriptor[];
	/** Everything answered, so one that isn't in the list doesn't run. */
	whole: boolean;
}

/** The terminals of this process and of the daemon that keeps them. */
export async function listTerminals(): Promise<Listed> {
	const own = await ptyTerminalList();
	try {
		const kept = (await daemonCall<TerminalDescriptor[]>('pty_terminal_list')) ?? [];
		const ids = new Set(own.map((t) => t.pty_id));
		return { list: [...own, ...kept.filter((t) => !ids.has(t.pty_id))], whole: true };
	} catch {
		return { list: own, whole: false };
	}
}

export const descriptorOf = (
	tab: Pick<TerminalTab, 'id' | 'ptyId'>,
	list: readonly TerminalDescriptor[]
) =>
	list.find((d) => d.pty_id === tab.ptyId) ??
	list.find((d) => d.terminal_id === tab.id && d.status === 'running') ??
	null;

/** What it runs and where: "claude · web". */
export function terminalName(tab: TerminalTab, listed: Listed | null): string {
	const d = listed ? descriptorOf(tab, listed.list) : null;
	return formatTerminalTitle({
		cwd: tab.spec.cwd,
		argv: tab.spec.cmd,
		title: tab.title,
		foreground: d?.foreground_command?.name ?? null,
		agentLabel: d?.label ?? null,
		home: getHomeSync(),
	}).label;
}

/** A shell that waits for commands, not one running a script. */
function isPromptShell(argv: readonly string[]): boolean {
	return argv.slice(1).every((a) => a.startsWith('-') && !/^-[a-z]*c/.test(a));
}

const SHELL = /^-?(bash|zsh|sh|fish|dash|ksh|nu|csh|tcsh|pwsh|powershell|cmd)(\.exe)?$/i;
const isShell = (name: string) => SHELL.test(name.split(/[/\\]/).pop() ?? '');

export type Standing =
	/** Its process is over. */
	| 'over'
	/** Nothing in it would be lost: a shell at its prompt. */
	| 'idle'
	/** A conversation's: its host starts and ends it, a tab only shows it. */
	| 'hosted'
	/** It runs something, or that can't be told. */
	| 'busy';

export function standingOf(tab: TerminalTab, listed: Listed | null): Standing {
	if (tab.status === 'exited' || tab.status === 'error') return 'over';
	if (tab.spec.conversationId) return 'hosted';
	// A window onto a tmux session, which goes on without it.
	if (tab.spec.cmd[0] === 'tmux' && tab.spec.cmd.includes('attach-session')) return 'idle';
	const d = listed ? descriptorOf(tab, listed.list) : null;
	if (!d) return listed?.whole && tab.ptyId ? 'over' : 'busy';
	if (d.status === 'exited') return 'over';
	const front = d.foreground_command;
	if (!front || d.child_pid == null || front.pid !== d.child_pid || !isShell(front.name)) {
		return 'busy';
	}
	if (tab.spec.wrap) {
		// The shell around an agent is in front too while the agent runs. Only
		// the agent's own word says that it has left.
		return !tab.claudeSessionId && tab.lastClaudeSessionId ? 'idle' : 'busy';
	}
	return isPromptShell(tab.spec.cmd) ? 'idle' : 'busy';
}
