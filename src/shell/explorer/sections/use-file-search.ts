// The Files filter: which files under a root have a name like the query.
//
// A match can appear in any folder, and watching all of them costs more than
// looking again (see `use-folder-watch.ts`). So the search repeats while a
// filter is on, and rests while the window is hidden.

import { useQuery } from '@tanstack/react-query';

import { queryKeys } from '@/lib/query-keys';
import { fsSearch } from '@/lib/tauri-cmd';

const AT_LEAST_MS = 2_000;
/** Rest this many times longer than the last search took. */
const REST = 20;

/** How long the last search of a root took, in ms. */
const took = new Map<string, number>();

export function useFileSearch(
	root: string,
	query: string,
	opts: { showHidden: boolean; showIgnored: boolean; enabled: boolean }
) {
	const { showHidden, showIgnored, enabled } = opts;
	return useQuery({
		queryKey: queryKeys.fs.search(root, query, showHidden, showIgnored),
		queryFn: async () => {
			const started = performance.now();
			try {
				return await fsSearch(root, query, showHidden, showIgnored);
			} finally {
				took.set(root, performance.now() - started);
			}
		},
		enabled,
		staleTime: AT_LEAST_MS,
		refetchInterval: () => Math.max(AT_LEAST_MS, REST * (took.get(root) ?? 0)),
	});
}
