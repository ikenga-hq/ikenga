// One package's own description file, read when it is picked, and how an
// install in flight reads. Shared by the Store's list and its side panel.

import { useQuery } from '@tanstack/react-query';
import type { NgwaStoreEntry } from '@/lib/ngwa/enrichment';
import { classifyInstallError } from '@/lib/ngwa/install-errors';
import type { InstallRun } from '@/lib/ngwa/install-progress';
import type { StoreManifest } from '@/lib/ngwa/store-detail';
import type { StorePkgVersion } from '@/lib/registry/client';
import { registryKeys } from '@/lib/registry/use-registry';

/**
 * Lazily reads one pkg's registry detail file (`pkgs/<short>.json`) and
 * returns the entry for `entry.latestVersion` (manifest, size, integrity).
 */
export type StoreDetailLoader = (
	entry: NgwaStoreEntry,
	signal?: AbortSignal
) => Promise<StorePkgVersion>;

export type PendingAction = 'install' | 'update';

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

/**
 * The detail file for one Store entry, keyed by name + version under the
 * registry namespace (so `useRefreshRegistry` invalidates it with the index).
 * Kept apart from `registryKeys.detail(name)`: that cache holds details parsed
 * by the registry-client's pinned schema, which drops `requires`/`signature`.
 * `enabled: false` (list rows) only reads whatever the cache already holds.
 */
export function useStoreDetail(
	entry: NgwaStoreEntry,
	loadDetail: StoreDetailLoader | undefined,
	enabled: boolean
) {
	return useQuery({
		queryKey: [...registryKeys.detail(entry.name), 'store', entry.latestVersion],
		queryFn: ({ signal }) => {
			if (!loadDetail) throw new Error('No registry detail loader');
			return loadDetail(entry, signal);
		},
		enabled: enabled && Boolean(loadDetail),
		staleTime: SIX_HOURS_MS,
		retry: false,
	});
}

export function manifestOf(version: StorePkgVersion | undefined): StoreManifest | null {
	return version?.manifest ?? null;
}

/**
 * What the sheet foot shows: the Store hook's progress run for this entry
 * when there is one, else a stand-in built from the surface's own promise
 * state (an `onInstall` that doesn't drive the progress store still gets an
 * indeterminate bar and a readable failure).
 */
export function footRun(
	run: InstallRun | null,
	pendingAction: PendingAction | null,
	actionError: string | null,
	name: string
): InstallRun | null {
	if (run && run.status !== 'done') return run;
	const base = {
		key: name,
		name,
		verb: pendingAction ?? 'install',
		stage: 'resolving',
		percent: null,
		detail: null,
		step: null,
		cancellable: false,
		cancelRequested: false,
	} as const;
	if (pendingAction) {
		return {
			...base,
			status: 'running',
			label: pendingAction === 'update' ? 'Updating' : 'Installing',
			error: null,
		};
	}
	if (actionError) {
		const error = classifyInstallError(actionError, name);
		return {
			...base,
			status: error.kind === 'cancelled' ? 'cancelled' : 'failed',
			label: '',
			error,
		};
	}
	return null;
}
