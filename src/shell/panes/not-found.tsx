// An address with nothing at it: no such file, or no such page of Ikenga. It says
// so and offers what was probably meant.

import { useQuery } from '@tanstack/react-query';
import { FileText, LayoutGrid, type LucideIcon } from 'lucide-react';
import { type ReactNode, useEffect } from 'react';
import { create } from 'zustand';
import { closeMatches } from '@/lib/panes/close-matches';
import { usePaneStore } from '@/lib/panes/pane-store';
import type { PaneView } from '@/lib/panes/types';
import { useEditingStore } from '@/lib/editing/editing-store';
import { hasKeptDraft } from '@/lib/editing/kept-drafts';
import { projectIdForCwd } from '@/lib/paths/project-root';
import { pathKey, splitPath } from '@/lib/paths/spelling';
import { useShellStore } from '@/lib/shell/shell-store';
import { fsSearch, fsStat } from '@/lib/tauri-cmd';
import { SmallButton } from '@/shell/changes/bits';
import { NAV_GROUPS } from '@/shell/nav-config';
import { SETTINGS_SECTIONS, settingsRoute } from '@/shell/settings/nav';

/** Files a pane was asked for and that aren't there, for its tab and address. */
export const useMissingFiles = create<{ paths: Record<string, true> }>(() => ({ paths: {} }));

const isFile = (path: string) => !/^[a-z][a-z0-9+.-]+:\/\//i.test(path);
/** What the host says of a file that isn't there. Anything else (not allowed, no
 *  answer, its drive isn't connected) is no reason to say so. */
const GONE = /^(?!.*drive_away:).*(?:os error [23]\b|does not exist)/i;

/** Whether `path` isn't there, asked when it is opened. A file that goes later
 *  is its viewer's to tell, and one with unsaved changes its editor's. */
export function useFileMissing(path: string): boolean {
	const unsaved = useEditingStore((s) =>
		Object.values(s.sessions).some((e) => e.path === path && (e.dirty || e.stash))
	);
	const { data } = useQuery({
		queryKey: ['file-missing', path],
		queryFn: () =>
			fsStat(path).then(
				() => false,
				(e) => GONE.test(e instanceof Error ? e.message : String(e)) && !hasKeptDraft(path)
			),
		enabled: isFile(path) && !unsaved,
		// It may be on its way: an agent names a file before it has written it.
		refetchInterval: (q) => (q.state.data ? 3000 : false),
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: 0,
		retry: false,
	});
	const missing = data === true && !unsaved;
	useEffect(() => {
		if (!missing) return;
		useMissingFiles.setState((s) => ({ paths: { ...s.paths, [path]: true } }));
		return () =>
			useMissingFiles.setState((s) => {
				const { [path]: _, ...paths } = s.paths;
				return { paths };
			});
	}, [missing, path]);
	return missing;
}

/** Enough for a large project; what is beyond it isn't suggested. */
const LOOK_AT = 5000;

/** The folder to look in: the project the file would be in, or its own. */
function useSearchRoot(path: string): string {
	const projects = useShellStore((s) => s.projects);
	const id = projectIdForCwd(
		pathKey(path),
		projects.map((p) => ({ id: p.id, roots: p.root_path ? [p.root_path] : [] }))
	);
	return projects.find((p) => p.id === id)?.root_path ?? splitPath(path).dir;
}

export function FileNotFound({ path, paneId }: { path: string; paneId: string | null }) {
	const root = useSearchRoot(path);
	const { name } = splitPath(path);
	const near = useQuery({
		queryKey: ['close-matches', root, path],
		queryFn: async () => {
			// By its ending, and by its name: that finds one in another folder even
			// where there are too many with that ending.
			const ending = /\.[^.]+$/.exec(name)?.[0] ?? name;
			const found = await Promise.all(
				[...new Set([ending, name])].map((q) => fsSearch(root, q, false, false, LOOK_AT))
			);
			return closeMatches(
				path,
				found.flatMap((f) => f.matches)
			);
		},
		retry: false,
	});
	const short = (p: string) =>
		pathKey(p).startsWith(`${pathKey(root)}/`) ? p.slice(root.length + 1) : p;
	return (
		<NotFound
			title="No file at this address."
			paneId={paneId}
			icon={FileText}
			looking={near.isPending}
			matches={(near.data ?? []).map((p) => ({
				key: p,
				label: short(p),
				view: { kind: 'artifact', path: p },
			}))}
		/>
	);
}

/** For the routers: a page of Ikenga that doesn't exist. */
export function PageNotFound({ path, paneId }: { path: string; paneId: string | null }) {
	const pages = [
		...NAV_GROUPS.flatMap((g) => g.items),
		{ to: '/settings', label: 'Settings' },
		...SETTINGS_SECTIONS.map((s) => ({ to: settingsRoute(s.id), label: s.label })),
	];
	const [only] = path.split(/[?#]/);
	return (
		<NotFound
			title="No page at this address."
			paneId={paneId}
			icon={LayoutGrid}
			matches={closeMatches(
				only ?? path,
				pages.map((p) => p.to)
			).map((to) => ({
				key: to,
				label: `${pages.find((p) => p.to === to)?.label ?? to}, ${to}`,
				view: { kind: 'route', path: to },
			}))}
		/>
	);
}

function NotFound({
	title,
	matches,
	looking = false,
	paneId,
	icon: Icon,
}: {
	title: string;
	matches: { key: string; label: string; view: PaneView }[];
	looking?: boolean;
	paneId: string | null;
	icon: LucideIcon;
}): ReactNode {
	const open = (view: PaneView) => {
		const panes = usePaneStore.getState();
		panes.replaceActiveViewAndPushHistory(paneId ?? panes.focusedId, view);
	};
	return (
		<section
			data-state="not-found"
			aria-label="Page not found"
			className="flex h-full w-full flex-col items-start gap-2 overflow-y-auto bg-background p-3.5 text-[13px] text-foreground"
		>
			<p role="alert" className="m-0 text-[var(--danger-text)]">
				{title}
			</p>
			<div role="status" className="text-muted-foreground">
				{looking
					? 'Looking for close matches…'
					: matches.length > 0
						? 'Close matches'
						: 'Nothing with a name like it was found.'}
			</div>
			{matches.length > 0 && (
				<ul className="m-0 flex w-full list-none flex-col p-0">
					{matches.map((m) => (
						<li key={m.key} className="min-w-0">
							<button
								type="button"
								onClick={() => open(m.view)}
								className="flex min-h-[30px] w-full items-center gap-2.5 rounded-[var(--radius-sm)] px-2 text-left outline-none hover:bg-[var(--bg-raised)] focus-visible:ring-2 focus-visible:ring-ring"
							>
								<Icon
									aria-hidden
									strokeWidth={1.75}
									className="size-4 shrink-0 text-muted-foreground"
								/>
								<span className="min-w-0 [overflow-wrap:anywhere]">{m.label}</span>
							</button>
						</li>
					))}
				</ul>
			)}
			<SmallButton
				onClick={() => {
					const panes = usePaneStore.getState();
					panes.addTab(paneId ?? panes.focusedId, { kind: 'new' });
				}}
			>
				Open something else
			</SmallButton>
		</section>
	);
}
