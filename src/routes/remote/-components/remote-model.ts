// Pure helpers for the remote client (G-ACCESS §3.12, §5.7; D-05
// `remote-client`). WP-74b.

import type { AccessStatus } from '@/lib/access/client';
import { TIER_WORDS } from '@/lib/access/words';
import { type AgentCli, agentCliOf } from '@/terminal/agent-cli';
import { isRunLive } from '@/lib/conversation/model';
import type { ConversationSource } from '@/lib/conversation/use-conversation';
import type {
	ChiCacheRow,
	ForegroundProcess,
	NotificationRow,
	TerminalDescriptor,
} from '@/lib/tauri-cmd';

/** §5.7: the post-hook annotates permission rows (WP-75). Absent until then. */
export type AnnotatedRow = NotificationRow & {
	can_decide?: boolean;
	waiting_on?: null | 'owner' | 'device' | 'approve';
};

/**
 * Why a permission card is read-only on this device, or `null` when it is
 * live. A card is live only when its row says `can_decide` (§3.12, §5.7;
 * D-7: a `dispatch` device sees the inbox read-only with its reason).
 */
export function inboxReadOnlyReason(row: AnnotatedRow, status: AccessStatus): string | null {
	if (row.resolvedAt) return 'Already answered';
	const tier = TIER_WORDS[status.credential.tier].label;
	if (row.can_decide === true) return null;
	switch (row.waiting_on) {
		case 'owner':
			return 'Waiting on the Owner';
		case 'device':
			return 'Answer on the device chosen for asks (this device only)';
		case 'approve':
			return `This device can’t answer requests: it is set to ${tier}`;
		default:
			break;
	}
	if (!status.caps.includes('approve')) return `This device can’t answer requests: it is set to ${tier}`;
	return 'Answer this on the computer for now';
}

// ── Dispatch targets ─────────────────────────────────────────────────────────
//
// The dispatch bar types into a terminal with `pty_write(text + '\r')`. Into a
// plain shell that runs the message as a command, so a terminal is a target
// only while its foreground process is an agent CLI; Chi runs take the text as
// a `chi_resume` follow-up prompt instead. Plain shells are never targets.

export type DispatchTarget =
	| { kind: 'pty'; key: string; ptyId: string; agent: AgentCli; label: string }
	| { kind: 'chi'; key: string; runId: string; label: string };

export interface SessionRow {
	id: string;
	label: string;
	detail: string;
	tone: 'live' | 'muted' | 'warn';
	/** Where the dispatch bar may send to this session, or `null` when it may
	 *  not (a plain shell, any terminal not running an agent CLI, or a Claude
	 *  session that was never a run). */
	target: DispatchTarget | null;
	/** What opening the row reads, or why there is nothing to read. */
	conversation: { source: ConversationSource } | { reason: string };
}

/** The part of a claude statusline snapshot that names its session. */
export type SessionReport = { session_id?: string };

/**
 * Which Claude session a terminal is showing. Two things must agree, or the
 * row says it can't tell:
 *
 * - the process in front is a claude Ikenga launched with THIS terminal's hook
 *   settings (`--settings …/claude-hooks-<terminal>.json` in its arguments);
 * - that terminal's status line reported a session id.
 *
 * The report alone is not enough: it outlives the claude that made it, so
 * after someone exits and types `claude` by hand it names the old session.
 */
export function terminalConversation(
	terminalId: string,
	agent: AgentCli | null,
	fg: ForegroundProcess | null | undefined,
	reports: Record<string, SessionReport> | null
): SessionRow['conversation'] {
	if (!agent) return { reason: 'No agent is running in this terminal.' };
	if (agent !== 'claude') {
		return {
			reason: `Ikenga can't read a ${agent} terminal's conversation. Open the terminal in the full app.`,
		};
	}
	const wired = (fg?.args ?? []).some((a) => a.endsWith(`claude-hooks-${terminalId}.json`));
	const sessionId = reports?.[terminalId]?.session_id;
	if (!wired || !sessionId) {
		return {
			reason:
				"Can't tell which Claude session this terminal is running, so its conversation can't be shown here. Look for it by name further down the list.",
		};
	}
	return { source: { kind: 'claude', sessionId } };
}

/** A run's state in the list. */
export function runStatusLabel(status: string): string {
	return status === 'awaiting_auth' ? 'needs permission' : status.replace(/_/g, ' ');
}

/** A Chi run, or a Claude session that was in a terminal, as a row. */
export function runRow(r: ChiCacheRow): SessionRow {
	// `chi_list` also lists Claude sessions that were never a run; their
	// "run id" is the session id. `chi_status` and `chi_resume` don't know
	// it, so such a session can be read but not sent to.
	const isRun = r.external_id !== r.run_id;
	const label = `${r.engine_id} · ${r.brief?.slice(0, 40) || r.run_id.slice(0, 8)}`;
	return {
		id: `run:${r.run_id}`,
		label,
		detail: runStatusLabel(r.status),
		tone: isRunLive(r.status) ? 'warn' : 'muted',
		target: isRun
			? { kind: 'chi', key: `run:${r.run_id}`, runId: r.run_id, label: `Chi · ${label}` }
			: null,
		conversation: {
			source: isRun ? { kind: 'run', runId: r.run_id } : { kind: 'claude', sessionId: r.run_id },
		},
	};
}

/**
 * Live terminals first, then recent Chi runs. `foreground` is the served
 * `pty_foreground_snapshot`, keyed by PTY id; a terminal it lacks falls back
 * to the descriptor's own `foreground_command`.
 */
export function sessionRows(
	terms: TerminalDescriptor[],
	runs: ChiCacheRow[],
	// `null` when an older daemon doesn't serve the snapshot.
	foreground: Record<string, ForegroundProcess> | null = {},
	reports: Record<string, SessionReport> | null = {}
): SessionRow[] {
	const rows: SessionRow[] = terms
		.filter((t) => t.status === 'running')
		.map((t) => {
			const fg = foreground?.[t.pty_id] ?? t.foreground_command;
			const label = t.label || t.title || t.argv.join(' ') || 'terminal';
			const agent = agentCliOf(fg);
			return {
				id: `pty:${t.pty_id}`,
				label,
				detail: fg?.name ? `live · ${fg.name}` : 'live',
				tone: 'live' as const,
				target: agent
					? {
							kind: 'pty' as const,
							key: `pty:${t.pty_id}`,
							ptyId: t.pty_id,
							agent,
							label: `${agent} · ${label}`,
						}
					: null,
				conversation: terminalConversation(t.terminal_id, agent, fg, reports),
			};
		});
	rows.push(...runs.slice(0, 8).map(runRow));
	return rows;
}

/** Every session the dispatch bar may send to, in session order. */
export function dispatchTargets(rows: SessionRow[]): DispatchTarget[] {
	return rows.flatMap((r) => (r.target ? [r.target] : []));
}

export const NO_AGENT_TARGET = 'No agent is running. Start a run above.';

/** Why a terminal target is no longer safe to write to, or `null` when its
 *  foreground (re-read right before the write) is still an agent CLI. */
export function foregroundRefusal(
	target: Extract<DispatchTarget, { kind: 'pty' }>,
	fg: ForegroundProcess | null
): string | null {
	if (agentCliOf(fg)) return null;
	const now = fg?.name ? `\`${fg.name}\`` : 'nothing';
	return `Not sent — ${target.label} is no longer running an agent (it is running ${now} now). Pick a target again.`;
}

/** "Pixel 9 · Chrome · Watch and instruct". */
export function credentialLine(status: AccessStatus): string {
	return TIER_WORDS[status.credential.tier].label;
}
