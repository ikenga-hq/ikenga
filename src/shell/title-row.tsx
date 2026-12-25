// WP-09 — the title row (D-01, `designs/frame-workbench-v4.html` `.titlebar`;
// spec §6A.4, which supersedes §3.2).
//
// On macOS: the project chip (⌘P), the branch chip, the search box (⌘K) and
// the "Needs you" button (⌘⇧U), which is the one place that counts what waits
// on you. Layout and the Companion toggle live in the status bar; window
// controls stay OS-native. The row itself is the window drag region.
//
// WP-46 (D-08 `native-menu-win`) adds one more control at the far left on
// Windows/Linux only: the `≡` button opening the native-menu tree as an
// in-app cascading menu (`NativeMenuCascade`, `./menu/cascade.tsx`) — those
// platforms get no OS application menu bar at all. `mac` is overridable
// (defaults to the live platform) so `title-row.test.tsx` can exercise both
// branches without depending on the module-load-time `isMac` constant.
//
// The project chip is the one project switcher (the rail-foot
// `ProjectIndicator` it was copied from is gone): store selectors, sort, and
// an optimistic `setActiveProject` with the store's own rollback. It also
// lists the projects other people shared with you (T1 remote sessions) under
// "Shared with you", and while inside a share it shows that project with a
// "shared" marker and a "Leave shared project" item first.
//
// The branch chip reads the active project's repo through the git pkg's
// `repo.snapshot` sidecar method — the same `pkgSidecarCall` path the
// Explorer's `useGitStatus()` already uses for `changes.list`, so no new Rust
// or iyke route. When the git pkg is absent, the project has no root, or the
// root is not a repo, the chip is hidden entirely (§3.2 row 10).

import { useQuery } from '@tanstack/react-query';
import {
	ChevronDown,
	Folder,
	FolderKanban,
	GitBranch,
	LogOut,
	Plus,
	Search,
	Users,
} from 'lucide-react';
import { useState } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/components/ui/utils';
import { ROLE_NAMES } from '@/lib/access/words';
import { labelFor } from '@/lib/keymap/registry';
import { usePaneStore } from '@/lib/panes/pane-store';
import { useShellStore } from '@/lib/shell/shell-store';
import {
	gitStatus,
	isRemoteWebSession,
	pkgKernelStatus,
	pkgSidecarCall,
	type Project,
} from '@/lib/tauri-cmd';
import { isWindows } from '@/lib/platform';
import { pauseFor, timed } from '@/lib/shell/git-pace';
import { isNotToBeLookedFor } from '@/lib/shell/git-refusals';
import { openCommandPalette } from './command-palette';
import { NativeMenuCascade } from './menu/cascade';
import { NeedsYouButton } from './notifications/needs-you';
import { leaveShare, openShare, pickOwnProject } from './people/shared-with-you';
import {
	useCurrentShare,
	useOwnProjectsInShare,
	useSharedProjects,
} from './people/use-shared-projects';

const GIT_PKG_ID = 'com.ikenga.git';
/** Where "2 modified" leads: the Changes tab. */
export const CHANGES_ROUTE = '/changes';

/** Where a branch name leads: the git package's branches where that package is
 *  installed, else the Changes tab, which names the branch. */
export async function openBranches(): Promise<void> {
	const status = await pkgKernelStatus().catch(() => null);
	const there = status?.installed?.some((p) => p.id === GIT_PKG_ID) ?? false;
	usePaneStore.getState().navigateFocused(there ? `/pkg/${GIT_PKG_ID}/branches` : CHANGES_ROUTE);
}

// ─── git summary ───────────────────────────────────────────────────────────

export interface GitRepoSummary {
	/** Short branch name, or the short head sha when detached. */
	branch: string;
	detached: boolean;
	/** Files with any change: staged + unstaged + untracked + conflicted. */
	modified: number;
}

/** Parse the sidecar's stdout (JSON-RPC, last non-empty line) into a summary;
 *  `null` for anything that is not an `ok: true` snapshot with a head. */
export function parseRepoSnapshot(stdout: string | null | undefined): GitRepoSummary | null {
	if (!stdout) return null;
	const line = stdout
		.split('\n')
		.map((l) => l.trim())
		.filter(Boolean)
		.pop();
	if (!line) return null;
	try {
		const parsed = JSON.parse(line) as {
			result?: {
				ok?: boolean;
				snapshot?: {
					branch?: string | null;
					detached?: boolean;
					headSha?: string | null;
					staged?: number;
					unstaged?: number;
					untracked?: number;
					conflicted?: number;
				};
			};
		};
		const snap = parsed.result?.ok === true ? parsed.result.snapshot : undefined;
		if (!snap) return null;
		const branch = snap.branch ?? (snap.headSha ? snap.headSha.slice(0, 7) : null);
		if (!branch) return null;
		const n = (v: number | undefined) => (typeof v === 'number' && v > 0 ? v : 0);
		return {
			branch,
			detached: snap.detached === true || !snap.branch,
			modified: n(snap.staged) + n(snap.unstaged) + n(snap.untracked) + n(snap.conflicted),
		};
	} catch {
		return null;
	}
}

/** Branch + modified count for the active project's root. Shared by the
 *  title-row branch chip and the status bar (one query key, one poll). */
export function useGitRepoSummary() {
	const activeProjectId = useShellStore((s) => s.activeProjectId);
	const rootPath = useShellStore(
		(s) => s.projects.find((p) => p.id === s.activeProjectId)?.root_path ?? null
	);
	const read = async (): Promise<GitRepoSummary | null> => {
		if (!rootPath) return null;
		const remote = isRemoteWebSession();
		try {
			const res = await gitStatus({
				root: rootPath,
				...(remote ? { projectId: activeProjectId ?? undefined } : {}),
			});
			const branch = res?.branch ?? (res?.headSha ? res.headSha.slice(0, 7) : null);
			if (!res || !branch) return null;
			return { branch, detached: res.detached, modified: res.modified };
		} catch (e) {
			// Where the app can't read git itself, the git package's reading is
			// used if it is installed. Not on Windows, where git by itself goes where
			// a project's files send it.
			const said = e instanceof Error ? e.message : String(e);
			if (remote || isWindows || isNotToBeLookedFor(said)) return null;
		}
		const stdin = JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'repo.snapshot',
			params: { repo: rootPath },
		});
		try {
			// Same two-name fallback as `useGitStatus()`.
			let res = await pkgSidecarCall(GIT_PKG_ID, 'pa-com-ikenga-git-repo', [], {
				stdin,
				timeoutSecs: 5,
			});
			if (!res?.ok) {
				res = await pkgSidecarCall(GIT_PKG_ID, 'default', [], { stdin, timeoutSecs: 5 });
			}
			if (!res?.ok) return null;
			return parseRepoSnapshot(res.stdout);
		} catch {
			return null;
		}
	};
	const pace = `summary:${rootPath}`;
	return useQuery<GitRepoSummary | null>({
		queryKey: ['git-repo-summary', activeProjectId, rootPath],
		enabled: !!rootPath,
		queryFn: () => timed(pace, read),
		refetchInterval: () => pauseFor(pace, 10_000),
		staleTime: 5_000,
	});
}

// ─── shared chip styling (tokens only) ─────────────────────────────────────

const CHIP =
	'flex h-7 items-center gap-2 rounded-[var(--radius-sm)] border border-transparent px-2 text-foreground outline-none transition-colors duration-[var(--motion-fast)] ease-[var(--ease-calm)] motion-reduce:transition-none hover:bg-[var(--bg-raised)] active:bg-[var(--border-soft)] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-expanded:border-border aria-expanded:bg-[var(--bg-raised)]';

// ─── project chip ──────────────────────────────────────────────────────────

function sortProjects(projects: Project[], activeProjectId: string | null): Project[] {
	// Same order as the rail indicator and `/settings/projects`: active first,
	// archived last, then position, then creation time.
	return projects.slice().sort((a, b) => {
		if (a.id === activeProjectId) return -1;
		if (b.id === activeProjectId) return 1;
		const aArc = a.archived_at != null ? 1 : 0;
		const bArc = b.archived_at != null ? 1 : 0;
		if (aArc !== bArc) return aArc - bArc;
		if (a.position !== b.position) return a.position - b.position;
		return a.created_at - b.created_at;
	});
}

export function ProjectChip() {
	const [open, setOpen] = useState(false);
	const projects = useShellStore((s) => s.projects);
	const activeProjectId = useShellStore((s) => s.activeProjectId);
	const setActiveProject = useShellStore((s) => s.setActiveProject);
	const share = useCurrentShare();
	const shares = useSharedProjects(open);
	const active = share ? undefined : projects.find((p) => p.id === activeProjectId);
	// In a share the store's active project is the shared one — it is not one
	// of "your" projects, so nothing in the list is current. The store's list
	// is broker-narrowed to the share, so fetch the real one outside the share.
	const ownActiveId = share ? null : activeProjectId;
	const ownProjects = useOwnProjectsInShare(share, open, projects);
	const sorted = sortProjects(ownProjects ?? [], ownActiveId);
	const loadingOwn = share !== null && ownProjects === null;
	const switchHint = labelFor('palette.projects');

	async function pick(id: string) {
		setOpen(false);
		try {
			await pickOwnProject(id, setActiveProject);
		} catch {
			// The store's optimistic flip already rolled back on error.
		}
	}

	function openProjectsSettings() {
		setOpen(false);
		usePaneStore.getState().navigateFocused('/settings/projects');
	}

	const name = share ? share.projectName : (active?.display_name ?? 'No project');
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<button
					type="button"
					data-testid="title-project-chip"
					aria-label={
						share
							? `Shared project: ${name}${share.ownerUsername ? ` by ${share.ownerUsername}` : ''} — switch project (${switchHint})`
							: `Project: ${name} — switch project (${switchHint})`
					}
					title={active?.root_path ?? undefined}
					data-shared={share ? 'true' : undefined}
					className={CHIP}
				>
					{share ? (
						<Users aria-hidden className="h-3.5 w-3.5 text-[var(--fg-muted)]" />
					) : (
						<Folder aria-hidden className="h-3.5 w-3.5 text-[var(--tint-files-fg)]" />
					)}
					<span className="max-w-[18rem] truncate text-sm font-semibold tracking-tight">
						{name}
					</span>
					{share && (
						<span
							data-testid="title-project-chip-shared"
							className="max-w-[10rem] truncate text-xs font-normal text-muted-foreground"
						>
							shared{share.ownerUsername ? ` by ${share.ownerUsername}` : ''}
						</span>
					)}
					<ChevronDown aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
					<kbd
						aria-hidden
						className="font-mono text-[length:var(--text-micro)] text-muted-foreground"
					>
						{switchHint}
					</kbd>
				</button>
			</PopoverTrigger>
			<PopoverContent side="bottom" align="start" className="w-64 p-2">
				{share && (
					<div className="mb-2 border-b border-border pb-2">
						<button
							type="button"
							data-testid="title-leave-shared"
							onClick={() => {
								setOpen(false);
								leaveShare();
							}}
							className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left text-sm font-medium outline-none transition-colors motion-reduce:transition-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
						>
							<LogOut aria-hidden className="h-3.5 w-3.5" />
							Leave shared project
						</button>
					</div>
				)}
				{(!share || loadingOwn || sorted.length > 0) && (
					<div className="px-2 pb-2 pt-1 text-xs font-medium text-muted-foreground">
						{share ? 'Your projects' : 'Switch project'}
					</div>
				)}
				<ul className="flex max-h-72 flex-col overflow-y-auto">
					{sorted.map((p) => (
						<li key={p.id}>
							<button
								type="button"
								onClick={() => void pick(p.id)}
								aria-current={p.id === ownActiveId ? 'true' : undefined}
								className={cn(
									'flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left text-sm outline-none transition-colors motion-reduce:transition-none',
									'hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
									p.id === ownActiveId && 'bg-accent/60 font-medium',
									p.archived_at != null && 'opacity-60'
								)}
							>
								<span
									aria-hidden
									className="inline-block h-3 w-3 shrink-0 rounded-full border border-border"
									style={{ background: p.color ?? 'var(--fg-faint)' }}
								/>
								{p.icon && <span className="text-sm leading-none">{p.icon}</span>}
								<span className="flex-1 truncate">{p.display_name}</span>
								{p.id === ownActiveId && (
									<span className="text-xs text-muted-foreground">Active</span>
								)}
								{p.archived_at != null && (
									<span className="text-xs text-muted-foreground">Archived</span>
								)}
							</button>
						</li>
					))}
					{loadingOwn && (
						<li
							data-testid="title-own-projects-loading"
							className="px-2 py-3 text-center text-xs text-muted-foreground"
						>
							Loading your projects…
						</li>
					)}
					{!share && sorted.length === 0 && (
						<li className="px-2 py-3 text-center text-xs text-muted-foreground">
							Loading projects…
						</li>
					)}
				</ul>
				{shares.length > 0 && (
					<div data-testid="title-shared-section" className="mt-2 border-t border-border pt-2">
						<div className="px-2 pb-1 text-xs font-medium text-muted-foreground">
							Shared with you
						</div>
						<ul className="flex max-h-40 flex-col overflow-y-auto">
							{shares.map((s) => (
								<li key={s.projectKey}>
									<button
										type="button"
										onClick={() => {
											setOpen(false);
											openShare(s);
										}}
										className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left text-sm outline-none transition-colors motion-reduce:transition-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
									>
										<Users aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
										<span className="flex-1 truncate">{s.projectName}</span>
										<span className="max-w-[9rem] truncate text-xs text-muted-foreground">
											{s.ownerUsername ?? 'someone'} · {ROLE_NAMES[s.role]}
										</span>
									</button>
								</li>
							))}
						</ul>
					</div>
				)}
				{/* In a share these act on the OWNER's settings through the share, so hide them. */}
				{!share && (
					<div className="mt-2 border-t border-border pt-2">
						<button
							type="button"
							onClick={openProjectsSettings}
							className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left text-sm text-muted-foreground outline-none transition-colors motion-reduce:transition-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
						>
							<Plus aria-hidden className="h-3.5 w-3.5" />
							New project…
						</button>
						<button
							type="button"
							onClick={openProjectsSettings}
							className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left text-sm text-muted-foreground outline-none transition-colors motion-reduce:transition-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
						>
							<FolderKanban aria-hidden className="h-3.5 w-3.5" />
							Manage projects…
						</button>
					</div>
				)}
			</PopoverContent>
		</Popover>
	);
}

// ─── branch chip ───────────────────────────────────────────────────────────

export function BranchChip() {
	const { data } = useGitRepoSummary();
	if (!data) return null;
	return (
		<button
			type="button"
			data-testid="title-branch-chip"
			onClick={() => void openBranches()}
			aria-label={`Branch: ${data.branch}${data.detached ? ' (detached)' : ''} — open branches`}
			className={cn(CHIP, 'text-muted-foreground')}
		>
			<GitBranch aria-hidden className="h-3.5 w-3.5" />
			<span className="max-w-[14rem] truncate font-mono text-[length:var(--text-caption)] font-medium">
				{data.branch}
			</span>
			<ChevronDown aria-hidden className="h-3.5 w-3.5" />
		</button>
	);
}

// ─── search ────────────────────────────────────────────────────────────────

/** Looks like a field, opens the palette: one search, with one set of keys. */
function SearchBox() {
	const key = labelFor('palette.open');
	return (
		<button
			type="button"
			data-testid="title-search"
			onClick={() => openCommandPalette()}
			aria-label={key ? `Go to anything (${key})` : 'Go to anything'}
			className="flex h-7 w-[380px] min-w-[7rem] shrink items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--edge)] bg-[var(--bg-base)] px-2.5 text-[13px] text-muted-foreground outline-none transition-colors motion-reduce:transition-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
		>
			<Search aria-hidden className="h-3.5 w-3.5 shrink-0" />
			<span className="min-w-0 flex-1 truncate text-left">Go to anything</span>
			{key && (
				<kbd aria-hidden className="shrink-0 font-mono text-xs">
					{key}
				</kbd>
			)}
		</button>
	);
}

// ─── the row ───────────────────────────────────────────────────────────────

export function TitleRow({ mac }: { mac?: boolean } = {}) {
	return (
		<div
			role="toolbar"
			aria-label="Title row"
			data-testid="title-row"
			data-tauri-drag-region
			className="flex h-11 flex-none items-center gap-3 border-b border-border bg-[var(--bg-surface)] px-3"
		>
			{/* Equal flexible sides keep the search box centred in the window. */}
			<div data-tauri-drag-region className="flex min-w-0 flex-1 items-center gap-3">
				<NativeMenuCascade mac={mac} />
				<ProjectChip />
				<BranchChip />
			</div>
			<SearchBox />
			<div data-tauri-drag-region className="flex flex-1 items-center justify-end">
				<NeedsYouButton />
			</div>
		</div>
	);
}
