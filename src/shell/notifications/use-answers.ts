// Answering what needs you, for every surface that lists it (the panel, Home):
// which buttons a row has, sending the answer, and what became of it.
//
// A refused answer keeps its row, with the reason, even after the host has
// dropped it from the list: "it was already answered" has to be readable.

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { type NeedsYou, orderNeedsYou } from '@/lib/queries/needs-you';
import { invalidateNotifications } from '@/lib/queries/notifications';
import { type NotificationRow, notificationsMarkRead } from '@/lib/tauri-cmd';
import {
	hostDecideBlock,
	notificationActionButtons,
	notificationBlockedReason,
	refreshHostDecideBlock,
} from './actions';
import type { Outcome, RowButton } from './needs-you-row';

/** Kinds that wait until you wave them away; the rest end by themselves. */
const DISMISSABLE = new Set<NotificationRow['kind']>(['run_failed', 'violation', 'invite']);

/** One occurrence: a repeat that joins the same row is a new thing to answer. */
const occurrence = (row: NotificationRow) => `${row.id}:${row.count}`;

export interface AnswerSteps {
	/** The row is about to open something elsewhere. */
	onOpen?: () => void;
	/** An answer is on its way; the pressed button is about to disappear. */
	onSend?: () => void;
	/** The answer was taken, or the row was closed: it is about to leave. */
	onLeave?: () => void;
}

export interface Answers {
	/** The list, plus rows kept only for their refusal. */
	rows: NotificationRow[];
	/** Kept for its refusal: no longer on the list, nothing left to answer. */
	isOver: (row: NotificationRow) => boolean;
	outcomeOf: (row: NotificationRow) => Outcome | undefined;
	blockedReason: (row: NotificationRow, now: number) => string | null;
	buttonsFor: (row: NotificationRow, now: number) => RowButton[];
	act: (row: NotificationRow, id: RowButton['id'], steps?: AnswerSteps) => Promise<void>;
}

export function useAnswers(needs: Pick<NeedsYou, 'rows'>): Answers {
	const qc = useQueryClient();
	const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
	const [refused, setRefused] = useState<Record<number, NotificationRow>>({});
	const [block, setBlock] = useState<string | null>(() => hostDecideBlock());

	// Where requests are answered can change while the app runs (§5.1), and
	// does so with no event: ask again whenever a request arrives.
	const newest = needs.rows.reduce((max, r) => Math.max(max, r.id), 0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `newest` is the trigger
	useEffect(() => {
		let live = true;
		void refreshHostDecideBlock().then((b) => {
			if (live) setBlock(b);
		});
		return () => {
			live = false;
		};
	}, [newest]);

	const inList = useMemo(() => new Set(needs.rows.map((r) => r.id)), [needs.rows]);
	const rows = useMemo(
		() =>
			orderNeedsYou([...needs.rows, ...Object.values(refused).filter((r) => !inList.has(r.id))]),
		[needs.rows, refused, inList]
	);

	function settle(row: NotificationRow, outcome: Outcome | null) {
		setOutcomes(({ [occurrence(row)]: _was, ...rest }) =>
			outcome ? { ...rest, [occurrence(row)]: outcome } : rest
		);
	}

	const isOver = (row: NotificationRow) => !inList.has(row.id);
	const outcomeOf = (row: NotificationRow) => outcomes[occurrence(row)];

	async function act(row: NotificationRow, id: RowButton['id'], steps: AnswerSteps = {}) {
		const state = outcomeOf(row)?.state;
		if (state === 'sending' || state === 'done') return;
		if (id === 'dismiss' && isOver(row)) {
			steps.onLeave?.();
			setRefused(({ [row.id]: _row, ...rest }) => rest);
			settle(row, null);
			return;
		}
		const button = notificationActionButtons(row, Date.now(), block).find((b) => b.id === id);
		if (id !== 'dismiss' && !button) return;
		if (id === 'open' || id === 'fix') {
			steps.onOpen?.();
			void button?.run();
			return;
		}
		steps.onSend?.();
		settle(row, { state: 'sending', decision: id });
		let refusal: string | null;
		try {
			if (id === 'dismiss') {
				await notificationsMarkRead([row.id]);
				refusal = null;
			} else {
				refusal = (await button?.run()) ?? null;
			}
		} catch (e) {
			refusal = e instanceof Error ? e.message : String(e);
		}
		if (refusal == null) {
			steps.onLeave?.();
			settle(row, { state: 'done', decision: id });
		} else {
			setRefused((r) => ({ ...r, [row.id]: row }));
			settle(row, { state: 'refused', message: refusal });
		}
		await invalidateNotifications(qc);
	}

	return {
		rows,
		isOver,
		outcomeOf,
		blockedReason: (row, now) => notificationBlockedReason(row, now, block),
		buttonsFor: (row, now) => {
			if (isOver(row)) return [{ id: 'dismiss', label: 'Close', variant: 'ghost' }];
			const buttons: RowButton[] = notificationActionButtons(row, now, block);
			return DISMISSABLE.has(row.kind)
				? [...buttons, { id: 'dismiss', label: 'Dismiss', variant: 'ghost' }]
				: buttons;
		},
		act,
	};
}
