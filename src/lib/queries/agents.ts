// The agents a server with accounts knows of, and which of them are stopped.

import { queryOptions, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';

import { queryClient } from '@/lib/query-client';
import { queryKeys } from '@/lib/query-keys';
import { type AccessAgents, accessAgents, listen, type UnlistenFn } from '@/lib/tauri-cmd';

import { AI_ACCOUNTS_CHANGED_EVENT } from './ai-accounts';

export const accessAgentsQueryOptions = () =>
	queryOptions({
		queryKey: queryKeys.accessAgents,
		queryFn: () => accessAgents(),
		staleTime: 15_000,
		// An older server doesn't know it.
		retry: false,
	});

/** What a change answered is the newest there is. */
export function keepAccessAgents(data: AccessAgents): void {
	if (data) queryClient.setQueryData(queryKeys.accessAgents, data);
	void queryClient.invalidateQueries({ queryKey: queryKeys.accessAgents });
}

/** Kept current while shown. */
export function useAccessAgents() {
	useEffect(() => {
		let stop: UnlistenFn | null = null;
		let active = true;
		listen(AI_ACCOUNTS_CHANGED_EVENT, () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.accessAgents });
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
	}, []);
	return useQuery(accessAgentsQueryOptions(), queryClient);
}
