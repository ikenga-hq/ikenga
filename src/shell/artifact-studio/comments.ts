// The comments on one page: reading them, and what can be done with one. The
// list beside the page and the numbers on it are this same read.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { type Comment, type CommentStatus, commentList, commentSetStatus } from '@/lib/tauri-cmd';
import { toast } from '@/lib/toast';
import { errorText } from '@/lib/work-lists/words';

/** A comment on the page as a whole, not on a part of it. */
export const WHOLE_PAGE = 'body';

export interface NumberedComment extends Comment {
	/** Its number on the page and in the list: the order they were made in. */
	n: number;
}

const KEY = ['artifact-studio', 'comments'] as const;

/** Everything that shows comments or counts them, here and in the grid. */
export function useCommentsChanged() {
	const qc = useQueryClient();
	return useCallback(() => {
		void qc.invalidateQueries({ queryKey: ['artifact-studio'] });
		void qc.invalidateQueries({ queryKey: ['artifact-grid'] });
		void qc.invalidateQueries({ queryKey: ['gallery', 'open-comments'] });
	}, [qc]);
}

export function useComments(path: string) {
	const query = useQuery({
		queryKey: [...KEY, path],
		queryFn: () => commentList({ artifactPath: path, includeResolved: true }),
		// Agents mark them started and done, and nothing announces it.
		refetchInterval: 5_000,
		staleTime: 1_000,
		retry: false,
	});
	const changed = useCommentsChanged();
	const all = useMemo<NumberedComment[] | undefined>(
		() =>
			query.data && [...query.data].sort((a, b) => a.id - b.id).map((c, i) => ({ ...c, n: i + 1 })),
		[query.data]
	);
	const setStatus = useCallback(
		async (id: number, status: CommentStatus) => {
			try {
				await commentSetStatus(id, status);
			} catch (e) {
				toast({ label: `Couldn’t change that comment: ${errorText(e)}`, variant: 'error' });
			}
			changed();
		},
		[changed]
	);
	return {
		all,
		problem: query.isError ? errorText(query.error) : null,
		retry: () => void query.refetch(),
		setStatus,
	};
}
