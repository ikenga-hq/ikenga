// The shared Claude key and who runs on it. Anything that changes it arrives as
// `ai-accounts://changed`, and everything is read again. A key is never part of
// a query or a mutation: both keep what they were given.

import { queryOptions, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';

import { queryClient } from '@/lib/query-client';
import { queryKeys } from '@/lib/query-keys';
import { type AiAccounts, aiAccounts, listen, type UnlistenFn } from '@/lib/tauri-cmd';

export const AI_ACCOUNTS_CHANGED_EVENT = 'ai-accounts://changed';

export function aiAccountsQueryOptions() {
	return queryOptions({
		queryKey: queryKeys.aiAccounts,
		queryFn: () => aiAccounts(),
		staleTime: 15_000,
		// An older server doesn't know it: a form that waits for this shouldn't.
		retry: false,
	});
}

/** What a change answered is the newest there is. */
export function keepAiAccounts(data: AiAccounts): void {
	if (data) queryClient.setQueryData(queryKeys.aiAccounts, data);
	else void queryClient.invalidateQueries({ queryKey: queryKeys.aiAccounts });
}

/** The accounts, kept current while shown. The app's one client is named here:
 *  a conversation is also drawn where nothing provides it. */
export function useAiAccounts(enabled = true) {
	useEffect(() => {
		if (!enabled) return;
		let stop: UnlistenFn | null = null;
		let active = true;
		listen(AI_ACCOUNTS_CHANGED_EVENT, () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.aiAccounts });
		}).then(
			(off) => {
				if (active) stop = off;
				else off();
			},
			() => {}
		);
		return () => {
			active = false;
			stop?.();
		};
	}, [enabled]);
	return useQuery({ ...aiAccountsQueryOptions(), enabled }, queryClient);
}
