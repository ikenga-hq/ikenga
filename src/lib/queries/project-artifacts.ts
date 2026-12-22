// The project's artifacts: the one read of them for the gallery, Home, the
// sidebar and search, so they list the same things, and all say it when some
// are missing.

import { queryOptions, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useArtifactMarks, withMarks } from '@/lib/artifact/marks';
import { type ArtifactRow, projectArtifactsScan } from '@/lib/tauri-cmd';

/** What a list leaves out, when it couldn't look everywhere. */
export interface ArtifactGaps {
	stoppedEarly: boolean;
	lookedAt: number;
	unreadable: string[];
	unreadableCount: number;
}

export interface ArtifactCatalog {
	rows: ArtifactRow[];
	gaps: ArtifactGaps | null;
}

export function projectArtifactsQueryOptions(rootPath: string | null) {
	return queryOptions({
		queryKey: ['project-artifacts', rootPath] as const,
		queryFn: async (): Promise<ArtifactCatalog> => {
			const scan = await projectArtifactsScan(rootPath);
			// A folder that isn't there is not a project with nothing in it.
			if (scan.root === 'missing') {
				throw new Error(`${rootPath} isn’t there. Check that its drive is connected.`);
			}
			if (scan.root === 'unreadable') throw new Error(`Ikenga isn’t allowed to read ${rootPath}.`);
			const partial = scan.stopped_early || scan.unreadable_count > 0;
			return {
				rows: scan.rows,
				gaps: partial
					? {
							stoppedEarly: scan.stopped_early,
							lookedAt: scan.looked_at,
							unreadable: scan.unreadable,
							unreadableCount: scan.unreadable_count,
						}
					: null,
			};
		},
		staleTime: 30_000,
	});
}

/** The walk has no change event, so it is made again this often while shown. */
const REWALK_MS = 60_000;

/** "Some artifacts may be missing", and why. */
export function gapsText(gaps: ArtifactGaps): { what: string; why: string } {
	const why: string[] = [];
	if (gaps.stoppedEarly) {
		why.push(
			`This project is very large: the ${gaps.lookedAt.toLocaleString()} files and folders nearest its top were looked at.`
		);
	}
	if (gaps.unreadableCount > 0) {
		const more = gaps.unreadableCount - gaps.unreadable.length;
		why.push(`Couldn’t read ${gaps.unreadable.join(', ')}${more > 0 ? ` and ${more} more` : ''}.`);
	}
	return { what: 'Some artifacts may be missing', why: why.join(' ') };
}

export interface ProjectArtifacts {
	/** Starred and sorted into kinds as set in the app; `undefined` until read. */
	rows: ArtifactRow[] | undefined;
	/** `none`: the project has no folder to look in. */
	state: 'none' | 'loading' | 'failed' | 'ready';
	/** Why the last read failed. With rows, they are from before. */
	problem: string | null;
	gaps: ArtifactGaps | null;
	readAt: number;
	retry: () => void;
}

export function useProjectArtifacts(rootPath: string | null): ProjectArtifacts {
	const query = useQuery({
		...projectArtifactsQueryOptions(rootPath),
		enabled: rootPath !== null,
		refetchInterval: REWALK_MS,
		refetchOnWindowFocus: true,
	});
	const marks = useArtifactMarks();
	const rows = useMemo(
		() => (query.data ? withMarks(query.data.rows, marks) : undefined),
		[query.data, marks]
	);
	return {
		rows,
		state: rootPath === null ? 'none' : rows ? 'ready' : query.isError ? 'failed' : 'loading',
		problem: query.isError
			? query.error instanceof Error
				? query.error.message
				: String(query.error)
			: null,
		gaps: query.data?.gaps ?? null,
		readAt: query.dataUpdatedAt,
		retry: () => void query.refetch(),
	};
}
