import { useQuery } from '@tanstack/react-query';
import { changesLastBy } from '@/lib/tauri-cmd';
import { useWho } from '@/shell/changes/use-changes';
import { usePlaceOf } from './page-place';

/** The agent that last changed the page, by the project's own record. Not who
 *  made it: nothing records that. "Not recorded" too when it can't be read, or
 *  when something else has changed the page since. */
export function useLastChangedBy(path: string): string {
	const who = useWho();
	const { root, rel, inProject } = usePlaceOf(path);
	const { data } = useQuery({
		// With the versions, so that a swap or a new one reads it again.
		queryKey: ['artifact-studio', 'versions', 'last-by', root, path],
		queryFn: () => changesLastBy(root, rel),
		enabled: inProject,
		refetchInterval: 15_000,
		retry: false,
	});
	return data ? who.nameOf([data.who]) : 'Not recorded';
}
