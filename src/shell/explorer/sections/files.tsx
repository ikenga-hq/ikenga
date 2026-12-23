import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
	ChevronDown,
	ChevronRight,
	Folder,
	FileText,
	FilePlus,
	FolderPlus,
	AlertCircle,
	Grid3x3,
	RefreshCw,
	Pencil,
	Trash2,
	MoreHorizontal,
	Search,
	X,
} from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useShellStore } from '@/lib/shell/shell-store';
import { useFilesStore } from '@/lib/shell/files-store';
import { usePaneStore } from '@/lib/panes/pane-store';
import { fsList, fsRootsList, type FileEntry } from '@/lib/tauri-cmd';
import { currentShare, isRemoteWebSession } from '@/lib/transport';
import { homeDir } from '@/lib/transport/path-shim';
import { isDefaultProject } from '@/lib/ngwa/use-store-install';
import { accessStatus } from '@/lib/access/client';
import { askForFoldersCopy, isAbsoluteServerPath } from '@/lib/fs-allowlist';
import {
	type CreateKind,
	SAVE_OR_DISCARD_FIRST,
	TRASH_UNAVAILABLE_MESSAGE,
	createFile,
	createFolder,
	dirOf,
	filesMenuDisabled,
	hasUnsavedEditsUnder,
	moveEntry,
	renameEntry,
	trashEntry,
	trashServed,
	usePendingCreate,
} from './file-ops';
import { createTerminalSession } from '@/terminal/single-terminal';
import { openArtifactGrid } from '@/lib/shell/artifact-grid-recents';
import { PinArtifactDialog } from '@/shell/panes/pin-artifact-dialog';
import { queryKeys } from '@/lib/query-keys';
import { ListRow, RowAction } from '@/components/ui/list-row';
import { FolderRefused, isFolderRefusal } from '@/components/folder-refused';
import { cn } from '@/components/ui/utils';
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useGitStatus } from '@/lib/shell/use-git-status';
import { Segmented } from '@/components/ui/segmented';
import { ChangedFiles } from './changed-files';
import { isOneFileShare } from '@/shell/changes/use-changes';
import { handToChi } from '@/shell/companion/companion-store';
import { EmptyState } from '@/components/states';
import { useEffectiveMenu } from '@/lib/actions/store';
import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';
import { resolveMenuItems } from '@/shell/menu/resolve';
import { EffectiveContextMenu } from '@/shell/menu/effective-context-menu';
import { copyText } from '@/lib/clipboard';
import { downloadLabel, downloadWithFeedback } from '@/viewer/chrome/download-file';
import { requestShareFile, useCanShareFile } from '@/shell/people/share-file';
import { sharedArtifactEntry } from '@/shell/people/share-landing';
import { useFileSearch } from './use-file-search';
import { useFolderWatch } from './use-folder-watch';

// Folders we never auto-list by default. The dot-file filter already catches
// `.git`, `.next`, `.cache`, `.turbo`, etc.; this catches the un-prefixed ones
// that can each hold tens of thousands of entries. Toggle off via the
// "Show ignored folders" view option (still lazy on expand).
const IGNORED_DIRS = new Set(['node_modules', 'target', 'dist', 'build', 'out']);

// `files` menu (G-ACTIONS §1.3): the row-kind applicability flags, and the
// shipped presentation the effective model doesn't carry.
const FILE_ROW = { file: true, dir: false } as const;
const DIR_ROW = { file: false, dir: true } as const;
const FILES_MENU_LABELS: Readonly<Record<string, string>> = {
	// Shipped wording on a directory row (the registry name is the id's).
	'open-terminal-here': 'Open in Terminal',
};
const FILES_MENU_ICONS = {
	'files.open-as-artifact-grid': <Grid3x3 className="h-3.5 w-3.5" />,
};

interface SortOptions {
	showHidden: boolean;
	showIgnored: boolean;
}

function sortEntries(list: FileEntry[], opts: SortOptions): FileEntry[] {
	const filtered = list.filter((e) => {
		if (!opts.showHidden && e.name.startsWith('.')) return false;
		if (!opts.showIgnored && e.isDir && IGNORED_DIRS.has(e.name)) return false;
		return true;
	});
	filtered.sort((a, b) => {
		if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
		return a.name.localeCompare(b.name);
	});
	return filtered;
}

function parentOf(p: string): string {
	const idx = p.lastIndexOf('/');
	return idx > 0 ? p.slice(0, idx) : p;
}

function stripTrailingSlash(p: string): string {
	return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * Focus an inline input on the next tick. Opened from a context menu, the
 * menu is still mounted (and trapping focus) during the render that mounts
 * the input; focusing straight away gets bounced back into the menu, the
 * input blurs, and a blur commits — so the input closed as soon as it opened.
 * Returns the effect cleanup.
 */
function focusSoon(el: HTMLInputElement | null, select = false): () => void {
	const t = window.setTimeout(() => {
		el?.focus();
		if (select) el?.select();
	}, 0);
	return () => window.clearTimeout(t);
}

/** Search results are keyed per root and query; any of them may now be stale. */
const FS_SEARCH_PREFIX = ['fs', 'search'] as const;

/** Drag payload for a Files row being moved onto a folder (F2). */
export const FILE_DRAG_MIME = 'application/x-ikenga-file-path';

function isFileDrag(e: React.DragEvent): boolean {
	return Array.from(e.dataTransfer.types).includes(FILE_DRAG_MIME);
}

/** The path of `p` relative to `root`, for the Move… input. */
function relativeTo(root: string, p: string): string {
	const r = stripTrailingSlash(root);
	return p.startsWith(`${r}/`) ? p.slice(r.length + 1) : p;
}

/** After a rename or move: drop the old path from the tree state and refresh
 *  both folders' listings and any search. */
function refreshAfterMove(
	qc: ReturnType<typeof useQueryClient>,
	from: string,
	to: string,
	prune: (paths: string[]) => void
) {
	prune([from]);
	void qc.invalidateQueries({ queryKey: queryKeys.fs.list(parentOf(from)) });
	if (dirOf(to) !== dirOf(from)) {
		void qc.invalidateQueries({ queryKey: queryKeys.fs.list(dirOf(to)) });
	}
	void qc.invalidateQueries({ queryKey: FS_SEARCH_PREFIX });
}

interface CreateEntryRowProps {
	/** The folder to create in, spelled as its listing's query key. */
	dir: string;
	kind: CreateKind;
	depth: number;
}

/** The inline "New file" / "New folder" row at the top of a folder: Enter
 *  creates, Esc cancels, leaving it empty cancels. A refused name keeps the
 *  row open with the reason under it. */
function CreateEntryRow({ dir, kind, depth }: CreateEntryRowProps) {
	const qc = useQueryClient();
	const cancel = usePendingCreate((s) => s.cancel);
	const setSelected = useFilesStore((s) => s.setSelected);
	const [value, setValue] = useState('');
	const [error, setError] = useState<string | null>(null);
	const busy = useRef(false);
	const inputRef = useRef<HTMLInputElement | null>(null);

	useEffect(() => focusSoon(inputRef.current), []);

	const commit = useCallback(async () => {
		if (busy.current) return;
		if (!value.trim()) {
			cancel();
			return;
		}
		busy.current = true;
		try {
			const path = kind === 'file' ? await createFile(dir, value) : await createFolder(dir, value);
			cancel();
			void qc.invalidateQueries({ queryKey: queryKeys.fs.list(dir) });
			void qc.invalidateQueries({ queryKey: FS_SEARCH_PREFIX });
			setSelected(path);
			if (kind === 'file') {
				// Opens in View; editing starts with Edit (F4).
				const { focusedId, addTab } = usePaneStore.getState();
				addTab(focusedId, { kind: 'artifact', path });
			}
		} catch (err) {
			setError(errorText(err));
		} finally {
			busy.current = false;
		}
	}, [value, kind, dir, cancel, qc, setSelected]);

	const indent = Math.min(depth, 10) * 12 + 8;
	const label = kind === 'file' ? 'New file name' : 'New folder name';
	return (
		<div data-testid="files-create-row">
			<div
				className="flex items-center gap-1 py-0.5 pr-2 text-xs"
				style={{ paddingLeft: `${indent}px` }}
			>
				<span className="h-3 w-3 shrink-0" aria-hidden />
				{kind === 'file' ? (
					<FileText className="h-3.5 w-3.5 shrink-0" />
				) : (
					<Folder className="h-3.5 w-3.5 shrink-0" />
				)}
				<input
					ref={inputRef}
					value={value}
					aria-label={label}
					placeholder={label}
					onChange={(e) => {
						setValue(e.target.value);
						setError(null);
					}}
					onKeyDown={(e) => {
						e.stopPropagation();
						if (e.key === 'Enter') {
							e.preventDefault();
							void commit();
						} else if (e.key === 'Escape') {
							e.preventDefault();
							cancel();
						}
					}}
					onBlur={() => void commit()}
					className="w-full min-w-0 rounded border border-border bg-background px-1 py-0 text-xs text-foreground outline-none focus:border-ring"
				/>
			</div>
			{error && (
				<div
					role="alert"
					className="flex items-start gap-1 px-2 py-1 text-xs text-destructive"
					style={{ paddingLeft: `${indent}px` }}
				>
					<AlertCircle className="h-3 w-3 shrink-0 mt-0.5" />
					<span className="truncate" title={error}>
						{error}
					</span>
				</div>
			)}
		</div>
	);
}

// 'right' splits horizontally (panes side by side), 'bottom' splits vertically
// (panes stacked). Matches the wording in the context menu.
type SplitMode = 'right' | 'bottom';

function openArtifactInSplit(path: string, mode: SplitMode) {
	// placeView with a split mode calls splitLeafAt under the hood — the new
	// leaf gets just the requested view, no clone of the active tab and no
	// cross-pane dedup. Using splitPane + addTab would clone the source pane's
	// active tab into the split AND run dedup that can steal focus back.
	const { focusedId, placeView } = usePaneStore.getState();
	placeView(focusedId, { kind: 'artifact', path }, mode);
}

function openTerminalAt(cwd: string, splitMode?: SplitMode) {
	const sessionId = createTerminalSession({ cwd });
	const view = { kind: 'terminal' as const, sessionId };
	const { focusedId, addTab, placeView } = usePaneStore.getState();
	if (splitMode) {
		placeView(focusedId, view, splitMode);
	} else {
		addTab(focusedId, view);
	}
}

// Build the visible set for a per-root search: every matched path plus every
// directory between it and the root (exclusive). Anything in this set is
// rendered; dirs in this set auto-expand without touching the persisted
// `expanded` state.
function buildMatchSet(matches: readonly string[], rootPath: string): Set<string> {
	const set = new Set<string>();
	const rootWithSlash = rootPath.endsWith('/') ? rootPath : `${rootPath}/`;
	for (const m of matches) {
		if (!m.startsWith(rootWithSlash)) continue;
		set.add(m);
		let cur = m;
		while (true) {
			const idx = cur.lastIndexOf('/');
			if (idx <= 0) break;
			cur = cur.slice(0, idx);
			if (cur === rootPath || !cur.startsWith(rootWithSlash)) break;
			set.add(cur);
		}
	}
	return set;
}

interface TreeNodeProps {
	entry: FileEntry;
	depth: number;
	/** The section root this row sits under — what a Move… path is relative to. */
	rootPath: string;
	/** When provided, the tree is in search-filter mode: only entries whose
	 *  path is in `filter` render, and directories in `filter` auto-expand
	 *  (without writing to the persisted `expanded` set). */
	filter?: Set<string>;
}

function TreeNode({ entry, depth, rootPath, filter }: TreeNodeProps) {
	const persistedExpanded = useFilesStore((s) => s.expanded.has(entry.path));
	const expanded = filter ? filter.has(entry.path) && entry.isDir : persistedExpanded;
	const isSelected = useFilesStore((s) => s.selectedPath === entry.path);
	const toggle = useFilesStore((s) => s.toggle);
	const expand = useFilesStore((s) => s.expand);
	const collapse = useFilesStore((s) => s.collapse);
	const setSelected = useFilesStore((s) => s.setSelected);
	const prune = useFilesStore((s) => s.prune);
	const showHidden = useFilesStore((s) => s.showHidden);
	const showIgnored = useFilesStore((s) => s.showIgnored);
	const activeProjectId = useShellStore((s) => s.activeProjectId);
	const pendingCreate = usePendingCreate((s) =>
		entry.isDir && s.pending && s.pending.dir === stripTrailingSlash(entry.path)
			? s.pending.kind
			: null
	);
	const canTrash = trashServed();
	const qc = useQueryClient();

	// 'rename' edits the name (a path in it moves, relative to this folder);
	// 'move' edits the path from the section root (F2).
	const [renaming, setRenaming] = useState<false | 'rename' | 'move'>(false);
	const [renameValue, setRenameValue] = useState(entry.name);
	const [dropActive, setDropActive] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [pinOpen, setPinOpen] = useState(false);
	const renameInputRef = useRef<HTMLInputElement | null>(null);
	const rowRef = useRef<HTMLDivElement | null>(null);
	// Set by a menu item that opens an inline input (Rename, New file / folder).
	// The closing menu would otherwise hand focus back to the row, blurring the
	// input — and a blur commits (empty create → cancel, unchanged rename →
	// close). See also `focusSoon`.
	const keepFocusOnMenuClose = useRef(false);
	const onMenuCloseAutoFocus = useCallback((e: Event) => {
		if (!keepFocusOnMenuClose.current) return;
		keepFocusOnMenuClose.current = false;
		e.preventDefault();
	}, []);

	// When this row becomes the selected one (e.g. a file was revealed after
	// being opened in a pane), scroll it into view within the open section's
	// scroller. Runs on the mount where `isSelected` is first true — which, for
	// a lazily-rendered deep node, is exactly when its ancestors finish loading.
	useEffect(() => {
		if (isSelected) rowRef.current?.scrollIntoView({ block: 'nearest' });
	}, [isSelected]);

	// Re-create the select fn when flags change so the visible list updates
	// immediately. TanStack Query memoizes by reference, so we need a new fn
	// identity here.
	const selectSorted = useMemo(
		() => (list: FileEntry[]) => sortEntries(list, { showHidden, showIgnored }),
		[showHidden, showIgnored]
	);

	const childrenQuery = useQuery({
		queryKey: queryKeys.fs.list(entry.path),
		queryFn: () => fsList(entry.path),
		enabled: entry.isDir && expanded,
		staleTime: 30_000,
		select: selectSorted,
	});

	useFolderWatch(entry.path, entry.isDir && expanded);

	// If the directory disappeared, prune it from expanded so we don't
	// keep retrying on next mount.
	useEffect(() => {
		if (childrenQuery.isError && expanded) {
			prune([entry.path]);
		}
	}, [childrenQuery.isError, expanded, entry.path, prune]);

	const openFile = useCallback(() => {
		setSelected(entry.path);
		const focusedId = usePaneStore.getState().focusedId;
		usePaneStore.getState().addTab(focusedId, { kind: 'artifact', path: entry.path });
	}, [entry.path, setSelected]);

	const handleClick = useCallback(() => {
		if (renaming) return;
		if (entry.isDir) toggle(entry.path);
		else openFile();
	}, [entry.isDir, entry.path, renaming, toggle, openFile]);

	const startRename = useCallback(() => {
		setRenameValue(entry.name);
		setActionError(null);
		setRenaming('rename');
	}, [entry.name]);

	const startMove = useCallback(() => {
		setRenameValue(relativeTo(rootPath, entry.path));
		setActionError(null);
		setRenaming('move');
	}, [rootPath, entry.path]);

	useEffect(() => {
		if (renaming) return focusSoon(renameInputRef.current, true);
	}, [renaming]);

	const commitRename = useCallback(async () => {
		const next = renameValue.trim();
		const unchanged =
			renaming === 'move' ? next === relativeTo(rootPath, entry.path) : next === entry.name;
		if (!next || unchanged) {
			setRenaming(false);
			return;
		}
		try {
			const to = await renameEntry(
				entry.path,
				next,
				renaming === 'move' ? stripTrailingSlash(rootPath) : undefined
			);
			setRenaming(false);
			setActionError(null);
			refreshAfterMove(qc, entry.path, to, prune);
			setSelected(to);
		} catch (err) {
			setActionError(errorText(err));
		}
	}, [renameValue, renaming, rootPath, entry.path, entry.name, prune, qc, setSelected]);

	// Drag a row onto a folder (or onto a file, meaning its folder) to move it
	// there (F2). Same checks as Move….
	const dropDir = entry.isDir ? stripTrailingSlash(entry.path) : parentOf(entry.path);
	const onDragStart = useCallback(
		(e: React.DragEvent) => {
			if (renaming) return;
			e.dataTransfer.setData(FILE_DRAG_MIME, entry.path);
			e.dataTransfer.effectAllowed = 'move';
		},
		[entry.path, renaming]
	);
	const onDragOver = useCallback((e: React.DragEvent) => {
		if (!isFileDrag(e)) return;
		e.preventDefault();
		e.stopPropagation();
		e.dataTransfer.dropEffect = 'move';
		setDropActive(true);
	}, []);
	const onDragLeave = useCallback(() => setDropActive(false), []);
	const onDrop = useCallback(
		async (e: React.DragEvent) => {
			if (!isFileDrag(e)) return;
			e.preventDefault();
			e.stopPropagation();
			setDropActive(false);
			const from = e.dataTransfer.getData(FILE_DRAG_MIME);
			if (!from || dirOf(from) === dropDir) return;
			try {
				const to = await moveEntry(from, dropDir);
				setActionError(null);
				if (entry.isDir) expand(entry.path);
				refreshAfterMove(qc, from, to, prune);
				setSelected(to);
			} catch (err) {
				setActionError(errorText(err));
			}
		},
		[dropDir, entry.isDir, entry.path, expand, qc, prune, setSelected]
	);

	const handleDelete = useCallback(async () => {
		if (!trashServed()) {
			setActionError(TRASH_UNAVAILABLE_MESSAGE);
			return;
		}
		// Unsaved edits would be left with no file to save to.
		if (hasUnsavedEditsUnder(entry.path)) {
			setActionError(SAVE_OR_DISCARD_FIRST);
			return;
		}
		const ok = await confirmDialog(`Move "${entry.name}" to trash?`, { title: 'Move to Trash', kind: 'warning' });
		if (!ok) return;
		try {
			await trashEntry(entry.path);
			setActionError(null);
			prune([entry.path]);
			void qc.invalidateQueries({ queryKey: queryKeys.fs.list(parentOf(entry.path)) });
			void qc.invalidateQueries({ queryKey: FS_SEARCH_PREFIX });
		} catch (err) {
			setActionError(errorText(err));
		}
	}, [entry.path, entry.name, prune, qc]);

	// New file / New folder: a folder row creates inside itself (opening it
	// first), a file row in its parent, which is already open.
	const beginCreate = useCallback(
		(kind: CreateKind) => {
			setActionError(null);
			if (entry.isDir) expand(entry.path);
			const dir = entry.isDir ? entry.path : parentOf(entry.path);
			usePendingCreate.getState().begin(stripTrailingSlash(dir), kind);
		},
		[entry.isDir, entry.path, expand]
	);

	const handleRefresh = useCallback(() => {
		if (!entry.isDir) return;
		if (!expanded) {
			toggle(entry.path);
			return;
		}
		void qc.invalidateQueries({ queryKey: queryKeys.fs.list(entry.path) });
	}, [entry.isDir, entry.path, expanded, toggle, qc]);

	const children = childrenQuery.data;
	const error = childrenQuery.error
		? childrenQuery.error instanceof Error
			? childrenQuery.error.message
			: String(childrenQuery.error)
		: null;

	const terminalCwd = entry.isDir ? entry.path : parentOf(entry.path);
	const copyPath = useCallback(() => {
		void copyText(entry.path);
	}, [entry.path]);

	const { data: gitStatus } = useGitStatus();
	const fileGitStatus = entry.isDir ? undefined : gitStatus?.files.get(entry.path);
	const isDirtyFolder = entry.isDir ? gitStatus?.dirtyFolders.has(entry.path) : false;

	// The `files` menu (G-ACTIONS §1.3) — resolved only while this row's menu
	// is open (`EffectiveContextMenu`). The target is this row: a placement
	// `when` (a package's `file` glob) reads its path, and a user action run
	// from here gets it as `file.path`.
	const canShare = useCanShareFile(entry.isDir ? undefined : entry.path);
	const menuHandlers = {
		'new-file': () => {
			keepFocusOnMenuClose.current = true;
			beginCreate('file');
		},
		'new-folder': () => {
			keepFocusOnMenuClose.current = true;
			beginCreate('folder');
		},
		open: () => openFile(),
		'open-to-side': () => openArtifactInSplit(entry.path, 'right'),
		'open-below': () => openArtifactInSplit(entry.path, 'bottom'),
		'pin-sidebar': () => setPinOpen(true),
		'files.open-as-artifact-grid': () => void openArtifactGrid(activeProjectId, entry.path),
		'open-terminal-here': () => openTerminalAt(terminalCwd),
		'open-terminal-side': () => openTerminalAt(terminalCwd, 'right'),
		'open-terminal-below': () => openTerminalAt(terminalCwd, 'bottom'),
		'hand-to-chi': () => handToChi(entry.path),
		'copy-path': copyPath,
		'copy-name': () => void copyText(entry.name),
		'files.download': () => void downloadWithFeedback(entry.path),
		'files.share': () => void requestShareFile(entry.path),
		rename: () => {
			keepFocusOnMenuClose.current = true;
			startRename();
		},
		'files.move': () => {
			keepFocusOnMenuClose.current = true;
			startMove();
		},
		delete: () => void handleDelete(),
	};

	return (
		<div>
			<EffectiveContextMenu
				menuId="files"
				target={{ resource: entry.path }}
				conditions={entry.isDir ? DIR_ROW : { ...FILE_ROW, shareable: canShare }}
				handlers={menuHandlers}
				disabled={filesMenuDisabled}
				onCloseAutoFocus={onMenuCloseAutoFocus}
				labels={{ ...FILES_MENU_LABELS, 'files.download': downloadLabel() }}
				icons={FILES_MENU_ICONS}
			>
					<ListRow
						ref={rowRef}
						size="sm"
						selected={isSelected}
						onActivate={handleClick}
						indent={Math.min(depth, 10) * 12 + 8}
						title={entry.path}
						className={cn('w-max min-w-full gap-1', dropActive && 'ring-1 ring-inset ring-ring')}
						draggable={!renaming}
						onDragStart={onDragStart}
						onDragOver={onDragOver}
						onDragLeave={onDragLeave}
						onDrop={(e) => void onDrop(e)}
						data-drop-target={dropActive ? 'true' : undefined}
						actions={
							!renaming && (
								<div className="absolute right-1 top-1/2 hidden -translate-y-1/2 items-center gap-0.5 rounded bg-accent pl-1 group-hover/row:flex group-focus-within/row:flex">
									{entry.isDir && (
										<RowAction
											icon={<RefreshCw className="h-3 w-3" />}
											label="Refresh"
											onClick={handleRefresh}
										/>
									)}
									<RowAction
										icon={<Pencil className="h-3 w-3" />}
										label="Rename"
										onClick={startRename}
									/>
									{canTrash && (
										<RowAction
											icon={<Trash2 className="h-3 w-3" />}
											label="Move to trash"
											onClick={() => void handleDelete()}
											danger
										/>
									)}
								</div>
							)
						}
					>
						{entry.isDir ? (
							expanded ? (
								<ChevronDown className="h-3 w-3 shrink-0" />
							) : (
								<ChevronRight className="h-3 w-3 shrink-0" />
							)
						) : (
							<span className="h-3 w-3 shrink-0" aria-hidden />
						)}
						{entry.isDir ? (
							<Folder className={cn('h-3.5 w-3.5 shrink-0', isDirtyFolder && 'text-amber-400/90')} />
						) : (
							<FileText className={cn(
								'h-3.5 w-3.5 shrink-0',
								fileGitStatus === 'modified' && 'text-amber-400',
								fileGitStatus === 'added' && 'text-emerald-400',
								fileGitStatus === 'untracked' && 'text-emerald-500/80',
								fileGitStatus === 'conflicted' && 'text-red-400'
							)} />
						)}
						{renaming ? (
							<input
								ref={renameInputRef}
								value={renameValue}
								aria-label={renaming === 'move' ? `Move to (path from ${rootPath})` : 'New name'}
								onChange={(e) => setRenameValue(e.target.value)}
								onClick={(e) => e.stopPropagation()}
								onKeyDown={(e) => {
									e.stopPropagation();
									if (e.key === 'Enter') {
										e.preventDefault();
										void commitRename();
									} else if (e.key === 'Escape') {
										e.preventDefault();
										setRenaming(false);
									}
								}}
								onBlur={() => void commitRename()}
								className="w-full min-w-0 rounded border border-border bg-background px-1 py-0 text-xs text-foreground outline-none focus:border-ring"
							/>
						) : (
							<span className={cn(
								'flex-1 whitespace-nowrap',
								fileGitStatus === 'modified' && 'text-amber-400 font-medium',
								fileGitStatus === 'added' && 'text-emerald-400 font-medium',
								fileGitStatus === 'untracked' && 'text-emerald-500/80',
								fileGitStatus === 'conflicted' && 'text-red-400 font-medium'
							)}>
								{entry.name}
							</span>
						)}
						{entry.isDir && isDirtyFolder && (
							<span className="ml-1.5 h-1.5 w-1.5 rounded-full bg-amber-400/80 shrink-0" title="Contains modified files" />
						)}
						{!entry.isDir && fileGitStatus && (
							<span className={cn(
								'ml-auto font-mono text-[10px] font-semibold px-1 shrink-0',
								fileGitStatus === 'modified' && 'text-amber-400',
								fileGitStatus === 'added' && 'text-emerald-400',
								fileGitStatus === 'untracked' && 'text-emerald-500/80',
								fileGitStatus === 'conflicted' && 'text-red-400'
							)}>
								{fileGitStatus === 'modified' && 'M'}
								{fileGitStatus === 'added' && 'A'}
								{fileGitStatus === 'untracked' && 'U'}
								{fileGitStatus === 'conflicted' && 'C'}
							</span>
						)}
					</ListRow>
			</EffectiveContextMenu>
			{pinOpen && (
				<PinArtifactDialog
					open
					onOpenChange={(o) => {
						if (!o) setPinOpen(false);
					}}
					path={entry.path}
					onPinned={() => setPinOpen(false)}
				/>
			)}
			{actionError && (
				<div
					role="alert"
					className="flex items-start gap-1 px-2 py-1 text-xs text-destructive"
					style={{ paddingLeft: `${Math.min(depth, 10) * 12 + 8}px` }}
				>
					<AlertCircle className="h-3 w-3 shrink-0 mt-0.5" />
					<span className="truncate" title={actionError}>
						{actionError}
					</span>
				</div>
			)}
			{entry.isDir && expanded && (
				<div>
					{error && (
						<div
							role="alert"
							className="flex items-start gap-1 px-2 py-1 text-xs text-destructive"
							style={{ paddingLeft: `${Math.min(depth + 1, 10) * 12 + 8}px` }}
						>
							<AlertCircle className="h-3 w-3 shrink-0 mt-0.5" />
							<span className="truncate" title={error}>
								{error}
							</span>
							<button
								type="button"
								onClick={() => collapse(entry.path)}
								className="ml-auto rounded px-1 text-muted-foreground hover:bg-background"
							>
								hide
							</button>
						</div>
					)}
					{pendingCreate && <CreateEntryRow dir={entry.path} kind={pendingCreate} depth={depth + 1} />}
					{children
						?.filter((child) => !filter || filter.has(child.path))
						.map((child) => (
							<TreeNode
								key={child.path}
								entry={child}
								depth={depth + 1}
								rootPath={rootPath}
								filter={filter}
							/>
						))}
					{children && children.length === 0 && !error && !pendingCreate && (
						<div
							className="px-2 py-1 text-xs text-muted-foreground italic"
							style={{ paddingLeft: `${Math.min(depth + 1, 10) * 12 + 8}px` }}
						>
							empty
						</div>
					)}
				</div>
			)}
		</div>
	);
}

interface RootSectionProps {
	rootPath: string;
	/** This is the single expanded section in the accordion. */
	isOpen: boolean;
	/** Which edge of the shared scroller this header sticks to. Headers at/above
	 *  the open section stick to the top; headers below it stick to the bottom.
	 *  Because same-edge sticky siblings push each other out, only one stays
	 *  visibly stuck per edge — the rest scroll. */
	stickyEdge: 'top' | 'bottom';
}

function RootSection({ rootPath, isOpen, stickyEdge }: RootSectionProps) {
	const qc = useQueryClient();
	const showHidden = useFilesStore((s) => s.showHidden);
	const showIgnored = useFilesStore((s) => s.showIgnored);
	const storedQuery = useFilesStore((s) => s.queries[rootPath] ?? '');
	const setQuery = useFilesStore((s) => s.setQuery);
	const toggleRoot = useFilesStore((s) => s.toggleRoot);
	const pendingCreate = usePendingCreate((s) =>
		s.pending && s.pending.dir === stripTrailingSlash(rootPath) ? s.pending.kind : null
	);
	const beginRootCreate = useCallback(
		(kind: CreateKind) => usePendingCreate.getState().begin(stripTrailingSlash(rootPath), kind),
		[rootPath]
	);
	const prune = useFilesStore((s) => s.prune);
	const setSelected = useFilesStore((s) => s.setSelected);
	const [dropError, setDropError] = useState<string | null>(null);
	// A row dropped on the section's empty space (or on its header) moves to
	// the root folder; drops on a row are handled, and stopped, by that row.
	const onRootDragOver = useCallback((e: React.DragEvent) => {
		if (!isFileDrag(e)) return;
		e.preventDefault();
		e.dataTransfer.dropEffect = 'move';
	}, []);
	const onRootDrop = useCallback(
		async (e: React.DragEvent) => {
			if (!isFileDrag(e)) return;
			e.preventDefault();
			const from = e.dataTransfer.getData(FILE_DRAG_MIME);
			const dir = stripTrailingSlash(rootPath);
			if (!from || dirOf(from) === dir) return;
			try {
				const to = await moveEntry(from, dir);
				setDropError(null);
				refreshAfterMove(qc, from, to, prune);
				setSelected(to);
			} catch (err) {
				setDropError(errorText(err));
			}
		},
		[rootPath, qc, prune, setSelected]
	);

	// Local input value tracks every keystroke; the store (and therefore the
	// search query key) is updated on a 200ms debounce so we don't fire one
	// `fs_search` per keystroke.
	const [inputValue, setInputValue] = useState(storedQuery);
	const debounceRef = useRef<number | null>(null);
	useEffect(() => {
		if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
		debounceRef.current = window.setTimeout(() => {
			setQuery(rootPath, inputValue.trim());
		}, 200);
		return () => {
			if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
		};
	}, [inputValue, rootPath, setQuery]);

	const selectSorted = useMemo(
		() => (list: FileEntry[]) => sortEntries(list, { showHidden, showIgnored }),
		[showHidden, showIgnored]
	);
	// An artifact-scope share may not list the project: the tree is the one
	// shared file (fixed for the page's life — entering a share reloads).
	const sharedFile = useMemo(() => sharedArtifactEntry(rootPath, currentShare()), [rootPath]);
	const rootQuery = useQuery({
		queryKey: queryKeys.fs.list(rootPath),
		queryFn: () => fsList(rootPath),
		enabled: isOpen && !sharedFile,
		staleTime: 30_000,
		select: selectSorted,
	});

	// Once it could be read: a folder that is allowed only now is watched too.
	useFolderWatch(rootPath, isOpen && !sharedFile && rootQuery.data !== undefined);

	const searchActive = storedQuery.length > 0 && !sharedFile;
	const searchQuery = useFileSearch(rootPath, storedQuery, {
		showHidden,
		showIgnored,
		enabled: searchActive && isOpen,
	});

	const matchSet = useMemo(() => {
		if (!searchActive || !searchQuery.data) return null;
		return buildMatchSet(searchQuery.data.matches, rootPath);
	}, [searchActive, searchQuery.data, rootPath]);

	const reload = useCallback(() => {
		void qc.invalidateQueries({ queryKey: queryKeys.fs.list(rootPath) });
		if (searchActive) {
			void qc.invalidateQueries({
				queryKey: queryKeys.fs.search(rootPath, storedQuery, showHidden, showIgnored),
			});
		}
	}, [qc, rootPath, searchActive, storedQuery, showHidden, showIgnored]);

	const clearSearch = useCallback(() => {
		setInputValue('');
		setQuery(rootPath, '');
	}, [rootPath, setQuery]);

	const displayName = rootPath.replace(/^.+\//, '') || rootPath;
	const error = rootQuery.error
		? rootQuery.error instanceof Error
			? rootQuery.error.message
			: String(rootQuery.error)
		: null;
	const entries = useMemo(
		() => (sharedFile ? [sharedFile] : rootQuery.data),
		[sharedFile, rootQuery.data]
	);

	const visibleEntries = useMemo(() => {
		if (!entries) return entries;
		if (!matchSet) return entries;
		return entries.filter((e) => matchSet.has(e.path));
	}, [entries, matchSet]);

	const searchError = searchQuery.error
		? searchQuery.error instanceof Error
			? searchQuery.error.message
			: String(searchQuery.error)
		: null;

	return (
		<>
			{/* Header is a DIRECT child of the shared scroller so same-edge sticky
			    headers push each other out — only one stays stuck per edge. */}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: a pointer drop zone for dragged rows; the keyboard path is the Move… item */}
			<div
				className={cn(
					'flex shrink-0 items-center justify-between border-b border-border bg-background px-2 py-1.5',
					'sticky z-10',
					stickyEdge === 'top' ? 'top-0' : 'bottom-0'
				)}
				onDragOver={onRootDragOver}
				onDrop={(e) => void onRootDrop(e)}
			>
				<button
					type="button"
					onClick={() => toggleRoot(rootPath)}
					className="flex min-w-0 flex-1 items-center gap-1 rounded px-1 py-0.5 text-left text-muted-foreground hover:bg-accent hover:text-accent-foreground"
					aria-expanded={isOpen}
					title={isOpen ? `Collapse ${rootPath}` : `Expand ${rootPath}`}
				>
					{isOpen ? (
						<ChevronDown className="h-3 w-3 shrink-0" />
					) : (
						<ChevronRight className="h-3 w-3 shrink-0" />
					)}
					<span className="truncate text-[10px] font-semibold uppercase tracking-wider">
						{displayName}
					</span>
					{!isOpen && searchActive && (
						<span
							className="ml-1 rounded bg-accent px-1 text-[9px] font-medium normal-case tracking-normal text-accent-foreground"
							title={`Search active: "${storedQuery}"`}
						>
							search
						</span>
					)}
				</button>
				{isOpen && (
					<div className="flex shrink-0 items-center gap-0.5">
						<button
							type="button"
							onClick={() => beginRootCreate('file')}
							className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
							title={`New file in ${displayName}`}
							aria-label="New file"
						>
							<FilePlus className="h-3 w-3" />
						</button>
						<button
							type="button"
							onClick={() => beginRootCreate('folder')}
							className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
							title={`New folder in ${displayName}`}
							aria-label="New folder"
						>
							<FolderPlus className="h-3 w-3" />
						</button>
						<button
							type="button"
							onClick={reload}
							className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
							title={`Reload ${rootPath}`}
							aria-label="Reload"
						>
							<RefreshCw className="h-3 w-3" />
						</button>
					</div>
				)}
			</div>
			{isOpen && (
				// biome-ignore lint/a11y/noStaticElementInteractions: a pointer drop zone for dragged rows; the keyboard path is the Move… item
				<div
					className="border-b border-border"
					data-testid="files-root-drop"
					onDragOver={onRootDragOver}
					onDrop={(e) => void onRootDrop(e)}
				>
					<div className="relative border-b border-border bg-background px-2 py-1">
						<Search className="pointer-events-none absolute left-3.5 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
						<input
							type="text"
							value={inputValue}
							onChange={(e) => setInputValue(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === 'Escape' && inputValue) {
									e.preventDefault();
									e.stopPropagation();
									clearSearch();
								}
							}}
							placeholder={`Search ${displayName}…`}
							className="h-6 w-full rounded border border-border bg-background pl-6 pr-6 text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-ring"
						/>
						{inputValue && (
							<button
								type="button"
								onClick={clearSearch}
								className="absolute right-3 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
								title="Clear search"
								aria-label="Clear search"
							>
								<X className="h-3 w-3" />
							</button>
						)}
					</div>
					{searchActive && searchQuery.data?.truncated && (
						<div className="px-3 py-1 text-[11px] text-muted-foreground italic">
							Showing first {searchQuery.data.matches.length} matches — refine your query.
						</div>
					)}
					{searchError && (
						<div className="flex items-start gap-1 px-3 py-1 text-xs text-destructive">
							<AlertCircle className="h-3 w-3 shrink-0 mt-0.5" />
							<span className="break-all" title={searchError}>
								{searchError}
							</span>
						</div>
					)}
					{error &&
						(isFolderRefusal(error) ? (
							<FolderRefused folder={rootPath} />
						) : (
							<div className="flex items-start gap-1 px-3 py-1 text-xs text-destructive">
								<AlertCircle className="h-3 w-3 shrink-0 mt-0.5" />
								<span className="break-all" title={error}>
									{error}
								</span>
							</div>
						))}
					{!entries && !error && (
						<div className="px-3 py-1 text-xs text-muted-foreground italic">loading…</div>
					)}
					{searchActive && searchQuery.isFetching && !searchQuery.data && (
						<div className="px-3 py-1 text-xs text-muted-foreground italic">searching…</div>
					)}
					{searchActive && matchSet && matchSet.size === 0 && (
						<div className="px-3 py-1 text-xs text-muted-foreground italic">No matches.</div>
					)}
					{dropError && (
						<div role="alert" className="flex items-start gap-1 px-3 py-1 text-xs text-destructive">
							<AlertCircle className="h-3 w-3 shrink-0 mt-0.5" />
							<span className="truncate" title={dropError}>
								{dropError}
							</span>
						</div>
					)}
					{pendingCreate && <CreateEntryRow dir={rootPath} kind={pendingCreate} depth={0} />}
					{visibleEntries?.map((entry) => (
						<TreeNode
							key={entry.path}
							entry={entry}
							depth={0}
							rootPath={rootPath}
							filter={matchSet ?? undefined}
						/>
					))}
				</div>
			)}
		</>
	);
}

/** The `files-view` menu (G-ACTIONS §1.3) — the Files "View options" `⋯`.
 *  Mounted only while that dropdown is open. Its two default items are
 *  checkboxes; a user / package item appended to the menu renders plain. */
function FilesViewMenuItems({
	showHidden,
	showIgnored,
	setShowHidden,
	setShowIgnored,
}: {
	showHidden: boolean;
	showIgnored: boolean;
	setShowHidden: (v: boolean) => void;
	setShowIgnored: (v: boolean) => void;
}) {
	const viewMenu = useEffectiveMenu('files-view');
	const rows = resolveMenuItems(viewMenu, {
		handlers: {
			'explorer.toggle-hidden': () => setShowHidden(!showHidden),
			'files.toggle-ignored': () => setShowIgnored(!showIgnored),
		},
		// Shipped wording.
		labels: { 'files.toggle-ignored': 'Show ignored folders' },
	});
	const checked: Record<string, boolean> = {
		'explorer.toggle-hidden': showHidden,
		'files.toggle-ignored': showIgnored,
	};
	return (
		<>
			{rows.map((row, i) =>
				row.kind === 'separator' ? (
					// biome-ignore lint/suspicious/noArrayIndexKey: separators are unkeyed structural markers
					<DropdownMenuSeparator key={`sep-${i}`} />
				) : row.display === 'checkbox' ? (
					<DropdownMenuCheckboxItem
						key={row.id}
						data-action={row.dataAction}
						checked={checked[row.id] ?? false}
						disabled={row.disabled}
						onCheckedChange={() => row.run()}
					>
						{row.label}
						{row.shortcut && <span className="ml-auto text-[10px] text-muted-foreground">{row.shortcut}</span>}
					</DropdownMenuCheckboxItem>
				) : (
					<DropdownMenuItem
						key={row.id}
						data-action={row.dataAction}
						disabled={row.disabled}
						title={row.disabledReason}
						variant={row.danger ? 'destructive' : undefined}
						onSelect={row.run}
					>
						{row.icon}
						{row.label}
						{row.shortcut && <DropdownMenuShortcut>{row.shortcut}</DropdownMenuShortcut>}
					</DropdownMenuItem>
				)
			)}
		</>
	);
}

export function FilesSection(_ctx: { projectId: string }) {
	const activeProject = useShellStore((s) => s.activeProject);
	const isRemote = isRemoteWebSession();
	const isDefault = isDefaultProject(activeProject?.id);
	const hasNoRoot = !activeProject?.root_path;
	const shouldFallbackToHome = isRemote && isDefault && hasNoRoot;

	const { data: homePath, isLoading: homeLoading } = useQuery({
		queryKey: ['fs', 'home'],
		queryFn: homeDir,
		enabled: shouldFallbackToHome,
		staleTime: Number.POSITIVE_INFINITY,
	});

	const { data: allowlist, isLoading: allowlistLoading } = useQuery({
		queryKey: ['fs', 'roots-list'],
		queryFn: () => fsRootsList(),
		enabled: shouldFallbackToHome,
		staleTime: 30_000,
	});

	const { data: status } = useQuery({
		queryKey: ['access', 'status'],
		queryFn: accessStatus,
		enabled: shouldFallbackToHome,
		staleTime: 60_000,
	});

	const effectiveHome = useMemo(() => {
		if (!shouldFallbackToHome) return null;
		if (homePath && homePath !== '~' && isAbsoluteServerPath(homePath)) {
			return homePath;
		}
		if (allowlist && allowlist.length > 0 && isAbsoluteServerPath(allowlist[0])) {
			return allowlist[0];
		}
		return null;
	}, [shouldFallbackToHome, homePath, allowlist]);

	const isAllowed = useMemo(() => {
		if (!shouldFallbackToHome || !effectiveHome) return false;
		if (!allowlist || allowlist.length === 0) return false;
		const target = stripTrailingSlash(effectiveHome);
		return allowlist.some((root) => {
			const r = stripTrailingSlash(root);
			return target === r || target.startsWith(`${r}/`);
		});
	}, [shouldFallbackToHome, effectiveHome, allowlist]);

	const roots = useMemo(() => {
		const list: string[] = [];
		if (activeProject?.root_path) {
			list.push(activeProject.root_path);
		} else if (shouldFallbackToHome && effectiveHome && isAllowed) {
			list.push(effectiveHome);
		}
		for (const r of activeProject?.extra_roots ?? []) {
			if (!list.includes(r)) list.push(r);
		}
		return list;
	}, [activeProject?.root_path, activeProject?.extra_roots, shouldFallbackToHome, effectiveHome, isAllowed]);

	const hydrated = useFilesStore((s) => s.hydrated);
	const hydrate = useFilesStore((s) => s.hydrate);
	const expandedRoot = useFilesStore((s) => s.expandedRoot);
	const setExpandedRoot = useFilesStore((s) => s.setExpandedRoot);
	const reveal = useFilesStore((s) => s.reveal);
	const storedScrollTop = useFilesStore((s) => s.scrollTop);
	const setScrollTop = useFilesStore((s) => s.setScrollTop);
	const showHidden = useFilesStore((s) => s.showHidden);
	const showIgnored = useFilesStore((s) => s.showIgnored);
	const setShowHidden = useFilesStore((s) => s.setShowHidden);
	const setShowIgnored = useFilesStore((s) => s.setShowIgnored);
	const scrollerRef = useRef<HTMLDivElement | null>(null);
	// "Changed" is about the project's own folder; extra folders stay in All.
	const changedRoot = isOneFileShare() ? null : activeProject?.root_path?.replace(/(.)\/+$/, '$1') || null;
	const [showing, setShowing] = useState<'all' | 'changed'>('all');
	const changed = showing === 'changed' && changedRoot !== null;

	// Index of the open root; headers at/above it stick to the top, those below
	// stick to the bottom. `-1` (none open) → everything sticks to the top.
	const openIndex = expandedRoot ? roots.indexOf(expandedRoot) : -1;

	useEffect(() => {
		void hydrate();
	}, [hydrate]);

	// First launch: open the first root so the accordion always starts with one
	// section expanded. Runs once, only after roots exist and hydration loaded
	// any persisted `expandedRoot` — so it never fights a manual collapse-to-none
	// or a persisted choice from a previous session.
	const didInitOpen = useRef(false);
	useEffect(() => {
		if (!hydrated || didInitOpen.current || roots.length === 0) return;
		didInitOpen.current = true;
		if (expandedRoot === null) setExpandedRoot(roots[0]);
	}, [hydrated, expandedRoot, roots, setExpandedRoot]);

	// Reveal-on-open: when a file is opened into a pane, open its root, expand
	// the ancestor dirs leading to it, and select it (TreeNode scrolls itself
	// into view). This effect lives in FilesMode, so it only runs while the
	// Files sidebar is mounted (i.e. "if the Files pane is open"). We seed the
	// last-handled nonce with whatever exists at mount so opening the pane does
	// not retroactively jump to an already-open file — only genuine opens after
	// mount trigger a reveal.
	const revealRequest = usePaneStore((s) => s.revealRequest);
	const lastRevealNonce = useRef<number | null>(
		usePaneStore.getState().revealRequest?.nonce ?? null
	);
	useEffect(() => {
		if (!revealRequest || lastRevealNonce.current === revealRequest.nonce) return;
		lastRevealNonce.current = revealRequest.nonce;
		const { path } = revealRequest;
		const root = roots.find(
			(r) => path === r || path.startsWith(r.endsWith('/') ? r : `${r}/`)
		);
		if (!root) return;
		// Ancestor dirs strictly between the root and the file. The root section's
		// expansion is governed by `expandedRoot`, and its direct children render
		// whenever it's open — so we only need the intermediate dirs in `expanded`.
		const ancestors: string[] = [];
		let cur = parentOf(path);
		while (cur.length > root.length && cur.startsWith(root)) {
			ancestors.push(cur);
			cur = parentOf(cur);
		}
		reveal(root, ancestors, path);
	}, [revealRequest, roots, reveal]);

	// Fix round 1 (item 10): `explorer.toggle-hidden` (⌘. / Ctrl+., DEC-26,
	// `defaults.ts`) already fires through the registry — `workspace.tsx`
	// registers its handler (`useFilesStore.getState().toggleShowHidden()`).
	// This section's own raw window listener duplicated that: with focus in
	// the Explorer both fired on the same keypress and the two toggles
	// cancelled out. The dispatcher is the only path now.

	// Restore the tree scroll once on hydrate. Re-apply after a beat so
	// late-resolving queries that grow the tree don't clobber it. Reveal-on-open
	// scroll-into-view (TreeNode) fires later as a passive effect, so it wins.
	// biome-ignore lint/correctness/useExhaustiveDependencies: storedScrollTop is read fresh from the closure but we deliberately don't re-run on every scroll-save.
	useLayoutEffect(() => {
		if (!hydrated || !scrollerRef.current) return;
		const el = scrollerRef.current;
		el.scrollTop = storedScrollTop;
		const t = window.setTimeout(() => {
			el.scrollTop = storedScrollTop;
		}, 200);
		return () => window.clearTimeout(t);
	}, [hydrated]);

	const scrollSaveRef = useRef<number | null>(null);
	const onScroll = useCallback(() => {
		if (!scrollerRef.current) return;
		const top = scrollerRef.current.scrollTop;
		if (scrollSaveRef.current !== null) window.clearTimeout(scrollSaveRef.current);
		scrollSaveRef.current = window.setTimeout(() => setScrollTop(top), 150);
	}, [setScrollTop]);

	return (
		<div className="flex h-full flex-col">
			<div className="flex items-center justify-between border-b border-border px-3 py-1.5">
				<span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
					Files
				</span>
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<button
							type="button"
							className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
							title="View options"
							aria-label="View options"
						>
							<MoreHorizontal className="h-3.5 w-3.5" />
						</button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="w-56">
						<FilesViewMenuItems
							showHidden={showHidden}
							showIgnored={showIgnored}
							setShowHidden={setShowHidden}
							setShowIgnored={setShowIgnored}
						/>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
			{changedRoot && (
				<div className="px-2 py-1.5">
					<Segmented
						ariaLabel="Which files"
						items={[
							{ id: 'all', label: 'All' },
							{ id: 'changed', label: 'Changed' },
						]}
						value={showing}
						onValueChange={(id) => setShowing(id === 'changed' ? 'changed' : 'all')}
					/>
				</div>
			)}
			{changed && changedRoot && (
				<div className="min-h-0 flex-1 overflow-y-auto">
					<ChangedFiles root={changedRoot} />
				</div>
			)}
			{/* Kept while "Changed" shows, so the tree comes back as it was. */}
			<div
				ref={scrollerRef}
				onScroll={onScroll}
				hidden={changed}
				className={cn('min-h-0 flex-1 overflow-auto', changed && 'hidden')}
			>
				{shouldFallbackToHome && (homeLoading || allowlistLoading) ? (
					<div className="px-3 py-2 text-xs text-muted-foreground italic">Loading files…</div>
				) : roots.length === 0 ? (
					shouldFallbackToHome && !effectiveHome ? (
						<EmptyState
							data-state="explorer-files-home-unknown"
							icon={Folder}
							heading="Home folder unavailable"
							body="Your home directory could not be determined for this session."
							action={{
								label: 'Open a folder…',
								onClick: () => usePaneStore.getState().navigateFocused('/settings/projects'),
							}}
						/>
					) : shouldFallbackToHome && !isAllowed ? (
						<EmptyState
							data-state="explorer-files-not-allowed"
							icon={Folder}
							heading="Not available for your access level"
							body={askForFoldersCopy(status ?? null)}
							action={{
								label: 'Open settings…',
								onClick: () => usePaneStore.getState().navigateFocused('/settings/storage'),
							}}
						/>
					) : (
						<EmptyState
							data-state="explorer-files-empty"
							icon={Folder}
							heading="No project open"
							body="Files, artifacts and sessions are all scoped to a project. Open one and every section fills."
							action={{
								label: 'Open a folder…',
								onClick: () => usePaneStore.getState().navigateFocused('/settings/projects'),
							}}
						/>
					)
				) : null}
				{roots.map((root, i) => (
					<RootSection
						key={root}
						rootPath={root}
						isOpen={expandedRoot === root}
						stickyEdge={openIndex === -1 || i <= openIndex ? 'top' : 'bottom'}
					/>
				))}
			</div>
		</div>
	);
}
