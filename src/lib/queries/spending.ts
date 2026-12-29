// The Spending page's data. Anything that changes it arrives as
// `spending://changed`, and everything is read again.

import { type QueryClient, queryOptions, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { invalidateNotifications } from '@/lib/queries/notifications';
import { queryKeys } from '@/lib/query-keys';
import { listen, spendingOverview, type UnlistenFn } from '@/lib/tauri-cmd';

export const SPENDING_CHANGED_EVENT = 'spending://changed';

/** `null`: the current month, whichever that is when it is read. */
export function spendingQueryOptions(month: string | null) {
	return queryOptions({
		queryKey: queryKeys.spending.month(month),
		queryFn: () => spendingOverview(month ?? undefined),
		staleTime: 15_000,
		// Heals a missed event, and a month that ended while this was open.
		refetchInterval: month === null ? 60_000 : false,
	});
}

/** After a change made here. An answered request also leaves "Needs you". */
export async function invalidateSpending(qc: QueryClient): Promise<void> {
	await Promise.all([
		qc.invalidateQueries({ queryKey: queryKeys.spending.all }),
		invalidateNotifications(qc),
	]);
}

export function useSpendingLiveSync(): void {
	const qc = useQueryClient();
	useEffect(() => {
		let stop: UnlistenFn | null = null;
		let active = true;
		listen(SPENDING_CHANGED_EVENT, () => {
			void qc.invalidateQueries({ queryKey: queryKeys.spending.all });
		}).then(
			(off) => {
				if (active) stop = off;
				else off();
			},
			// No events here: the timer above still reads it.
			() => {}
		);
		return () => {
			active = false;
			stop?.();
		};
	}, [qc]);
}
