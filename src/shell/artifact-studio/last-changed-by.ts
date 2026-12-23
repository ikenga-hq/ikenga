import { useQuery } from '@tanstack/react-query';
import { projectIdForCwd } from '@/lib/paths/project-root';
import { pathKey } from '@/lib/paths/spelling';
import { useShellStore } from '@/lib/shell/shell-store';
import { changesLastBy } from '@/lib/tauri-cmd';
import { useWho } from '@/shell/changes/use-changes';

/** The agent that last changed the page, by the project's own record. Not who
 *  made it: nothing records that. "Not recorded" too when it can't be read, or
 *  when something else has changed the page since. */
export function useLastChangedBy(path: string): string {
	const projects = useShellStore((s) => s.projects);
	const who = useWho();
	const file = pathKey(path);
	const id = projectIdForCwd(
		file,
		projects.map((p) => ({ id: p.id, roots: p.root_path ? [p.root_path] : [] }))
	);
	const root = projects.find((p) => p.id === id)?.root_path ?? null;
	const { data } = useQuery({
		// With the versions, so that a swap or a new one reads it again.
		queryKey: ['artifact-studio', 'versions', 'last-by', root, path],
		queryFn: () => {
			const top = pathKey(root as string).replace(/\/+$/, '');
			return changesLastBy(root as string, file.slice(top.length + 1));
		},
		enabled: root !== null,
		refetchInterval: 15_000,
		retry: false,
	});
	return data ? who.nameOf([data.who]) : 'Not recorded';
}
