// What people and agents may do with GitHub, and the requests about it. All of
// it is read again when the server says that something changed. The key is never
// part of a query or a mutation: both keep what they were given.

import { queryOptions, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';

import { queryClient } from '@/lib/query-client';
import { queryKeys } from '@/lib/query-keys';
import {
	listen,
	type Services,
	serviceRepos,
	serviceRequest,
	services,
	type UnlistenFn,
} from '@/lib/tauri-cmd';

import { AI_ACCOUNTS_CHANGED_EVENT } from './ai-accounts';

export const servicesQueryOptions = () =>
	queryOptions({
		queryKey: queryKeys.services,
		queryFn: () => services(),
		staleTime: 15_000,
		// An older server doesn't know it.
		retry: false,
	});

/** What a change answered is the newest there is. */
export function keepServices(data: Services): void {
	if (data) queryClient.setQueryData(queryKeys.services, data);
	void queryClient.invalidateQueries({ queryKey: queryKeys.services });
}

function useLive() {
	useEffect(() => {
		let stop: UnlistenFn | null = null;
		let active = true;
		listen(AI_ACCOUNTS_CHANGED_EVENT, () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.services });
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
}

/** Kept current while shown. */
export function useServices() {
	useLive();
	return useQuery(servicesQueryOptions(), queryClient);
}

/** One request, with all of what would be sent. */
export function useServiceRequest(id: string) {
	useLive();
	return useQuery(
		{
			queryKey: queryKeys.serviceRequest(id),
			queryFn: () => serviceRequest(id),
			retry: 1,
			gcTime: 60_000,
		},
		queryClient
	);
}

/** The projects the key can see, asked of GitHub only when they are needed. */
export const useServiceRepos = (enabled: boolean) =>
	useQuery(
		{
			queryKey: ['service-repos'],
			queryFn: () => serviceRepos(),
			enabled,
			staleTime: 5 * 60_000,
			retry: false,
		},
		queryClient
	);
