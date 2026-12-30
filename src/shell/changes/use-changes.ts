// The work tree's state for one project folder, shared by the tab and the
// sidebar, and what a person may do to it here.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';
import { create } from 'zustand';
import { accessStatus, disabledReason } from '@/lib/access/client';
import { queryKeys } from '@/lib/query-keys';
import { pauseFor, timed } from '@/lib/shell/git-pace';
import { useShellStore } from '@/lib/shell/shell-store';
import { currentShare } from '@/lib/transport';
import {
	type ChangeRefusal,
	type ChangesReply,
	type ChangeWho,
	type ChangesView,
	type CommitAuthor,
	changesView,
	isRemoteWebSession,
} from '@/lib/tauri-cmd';
import { sessionName } from '@/shell/companion/seat-sessions';
import { useSeatRoster } from '@/shell/companion/seat-roster';
import { type SessionState, useSessionStates } from '@/shell/companion/session-state';

const POLL_MS = 5000;
/** While a file is being written, which rarely takes longer. */
const SOON_MS = 1000;

/** Someone was shared one file of the project, not its changes. */
export const isOneFileShare = () => currentShare()?.scope === 'artifact';

/** The active project's folder, or `null` when it has none. */
export function useChangesRoot(): string | null {
	const root = useShellStore((s) => s.activeProject?.root_path);
	return root?.replace(/(.)\/+$/, '$1') || null;
}

export function useChanges(root: string | null, on = true) {
	return useQuery({
		queryKey: queryKeys.changes.view(root ?? ''),
		queryFn: () => timed(`changes:${root}`, () => changesView(root as string)),
		enabled: on && root !== null,
		refetchInterval: (q) =>
			pauseFor(
				`changes:${root}`,
				q.state.data?.files.some((f) => f.lock === 'changing') ? SOON_MS : POLL_MS
			),
		staleTime: 1000,
		retry: false,
	});
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** What this person may do. The host decides; this only says so beforehand. */
export function useMay(): {
	write: boolean;
	commit: boolean;
	/** Shared with this person: the account name to suggest for their commits. */
	member: string | null;
	/** Why not to `write`. */
	why: string;
	/** Why saved copies can't be deleted, or `null`. */
	keep: string | null;
} {
	const remote = isRemoteWebSession();
	const { data, isPending } = useQuery({
		queryKey: ['access', 'status'],
		queryFn: accessStatus,
		enabled: remote,
		staleTime: 60_000,
		retry: false,
	});
	return useMemo(() => {
		const why = 'Only an owner can let you commit or revert.';
		if (!remote) return { write: true, commit: true, member: null, why, keep: null };
		if (!data)
			return {
				write: !isPending,
				commit: !isPending,
				member: null,
				why,
				keep: isPending ? '' : null,
			};
		const no = disabledReason('changes_stage', data);
		return {
			write: !no,
			commit: !disabledReason('changes_commit', data),
			member: data.share ? data.principal.username : null,
			// Outside a share it is this device or sign-in that is limited.
			why: data.share || !no ? why : `${no}.`,
			keep: data.share
				? 'Only the owner can delete saved copies.'
				: disabledReason('changes_delete_copies', data),
		};
	}, [remote, data, isPending]);
}

/** Things to keep while the tab is closed and opened again. */
export const useDraft = create<{ byRoot: Record<string, string> }>(() => ({ byRoot: {} }));
export const setDraft = (root: string, message: string) =>
	useDraft.setState((s) => ({ byRoot: { ...s.byRoot, [root]: message } }));

/** Runs one request at a time and shows its outcome everywhere at once. */
export function useRun(root: string | null) {
	const qc = useQueryClient();
	const [busy, setBusy] = useState(false);
	const [refused, setRefused] = useState<ChangeRefusal | null>(null);
	const show = useCallback(
		(view: ChangesView | undefined) => {
			if (!root) return;
			if (view) qc.setQueryData(queryKeys.changes.view(root), view);
			else void qc.invalidateQueries({ queryKey: queryKeys.changes.view(root) });
			void qc.invalidateQueries({ queryKey: queryKeys.changes.details(root) });
			void qc.invalidateQueries({ queryKey: ['git-status'] });
		},
		[qc, root]
	);
	/** The reply, or `null` when it was refused or failed (and said so). */
	const run = useCallback(
		async (ask: (root: string) => Promise<ChangesReply>): Promise<ChangesReply | null> => {
			if (!root || busy) return null;
			setBusy(true);
			setRefused(null);
			try {
				// A read that began before the write must not land after it.
				await qc.cancelQueries({ queryKey: queryKeys.changes.view(root) });
				const reply = await ask(root);
				show(reply.view);
				if (reply.refused) {
					setRefused(reply.refused);
					return null;
				}
				return reply;
			} catch (e) {
				setRefused({ code: 'error', message: errorText(e) });
				return null;
			} finally {
				setBusy(false);
			}
		},
		[root, busy, qc, show]
	);
	return { run, busy, refused, setRefused, show };
}

export interface WhoLooks {
	/** "@lead", "@lead and @review", "Not known". */
	nameOf: (who: readonly ChangeWho[]) => string;
	/** The mark for all of them: the most urgent one's. */
	mark: (who: readonly ChangeWho[]) => 'waiting' | 'failed' | 'working' | 'done';
	/** One of them is working right now. */
	working: (who: readonly ChangeWho[]) => boolean;
	/** Its terminal is open, so it can be opened and asked. */
	live: (id: string) => boolean;
	stateOf: (id: string) => SessionState | null;
}

export function useWho(): WhoLooks {
	const roster = useSeatRoster();
	const states = useSessionStates(roster);
	return useMemo(() => {
		const seatOf = (id: string) =>
			roster.seats.find((s) => s.session?.kind === 'terminal' && s.session.terminal_id === id);
		const loose = (id: string) => roster.unseated.find((u) => u.id === id);
		const stateOf = (id: string) => {
			const seat = seatOf(id);
			if (seat) return states.of(`seat:${seat.id}`);
			return loose(id) ? states.of(`session:${id}`) : null;
		};
		const one = (w: ChangeWho) => {
			const seat = seatOf(w.id)?.name ?? w.seat;
			if (seat) return `@${seat}`;
			return loose(w.id) ? sessionName(w.id) : 'A session that ended';
		};
		return {
			nameOf: (who) => {
				const names = [...new Set(who.map(one))];
				if (names.length === 0) return 'Not known';
				return names.length === 1
					? names[0]!
					: `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
			},
			mark: (who) => {
				const all = who.map((w) => stateOf(w.id)).filter((s) => s !== null);
				if (all.some((s) => s.requests.length > 0)) return 'waiting';
				if (all.some((s) => s.failure)) return 'failed';
				return all.some((s) => s.group === 'working') ? 'working' : 'done';
			},
			working: (who) => who.some((w) => stateOf(w.id)?.group === 'working'),
			live: (id) => {
				const s = stateOf(id);
				return s !== null && s.doing.kind !== 'over';
			},
			stateOf,
		};
	}, [roster, states]);
}

const AUTHOR_KEY = 'ikenga.commit-author';

/** The name a member's commits carry, kept on this device. `null` for the owner. */
export function useAuthor(member: string | null) {
	const [kept, setKept] = useState<CommitAuthor | null>(() => {
		try {
			const v = JSON.parse(localStorage.getItem(AUTHOR_KEY) ?? 'null');
			return typeof v?.name === 'string' && typeof v.email === 'string' ? v : null;
		} catch {
			return null;
		}
	});
	const set = useCallback((author: CommitAuthor) => {
		setKept(author);
		try {
			localStorage.setItem(AUTHOR_KEY, JSON.stringify(author));
		} catch {
			// Asked again next time.
		}
	}, []);
	return { author: member === null ? null : (kept ?? { name: member, email: '' }), set };
}
