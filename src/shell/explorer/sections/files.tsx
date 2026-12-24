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
} from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useShellStore } from '@/lib/shell/shell-store';
import { useFilesStore } from '@/lib/shell/files-store';
import { usePaneStore } from '@/lib/panes/pane-store';
import { fsList, type FileEntry } from '@/lib/tauri-cmd';
import { currentShare } from '@/lib/transport';
import { askForFoldersCopy } from '@/lib/fs-allowlist';
import {
	type CreateKind,
	LEADS_NOWHERE,
	SAVE_OR_DISCARD_FIRST,
	TRASH_UNAVAILABLE_MESSAGE,
	baseName,
	createFile,
	createFolder,
	dirOf,
	linkMenuDisabled,
	trashMightFollow,
	trashMightFollowReason,
	trashQuestion,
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
import { type GitFileStatus, useGitStatus } from '@/lib/shell/use-git-status';
import { gitTrouble } from '@/lib/shell/git-refusals';
import { FileName } from '@/components/ui/file-name';
import { DropdownMenuRows } from '@/shell/menu/dropdown-rows';
import { SectionErrorRow } from '../section-error-row';
import { Segmented } from '@/components/ui/segmented';
import { OUT_OF_REACH, useOutOfReach } from '@/lib/transport/out-of-reach';
import { ChangedFiles } from './changed-files';
import { FolderPending, FolderRows } from './folder-rows';
import { isOneFileShare } from '@/shell/changes/use-changes';
import { handToChi } from '@/shell/companion/companion-store';
import { EmptyState } from '@/components/states';
import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';
import { EffectiveContextMenu } from '@/shell/menu/effective-context-menu';
import { copyText } from '@/lib/clipboard';
import { downloadLabel, downloadWithFeedback } from '@/viewer/chrome/download-file';
import { requestShareFile, useCanShareFile } from '@/shell/people/share-file';
import { sharedArtifactEntry } from '@/shell/people/share-landing';
import { useFindStore } from '@/lib/shell/find-store';
import { pathKey } from '@/lib/paths/spelling';
import { inTree, partsUnder } from './tree-paths';
import { useProjectRoots } from './use-project-roots';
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
	return partsUnder(root, p)?.join('/') ?? p;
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
	void qc.invalidateQueries({ queryKey: queryKeys.fs.list(dirOf(from)) });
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

interface TreeNodeProps {
	entry: FileEntry;
	depth: number;
	/** The section root this row sits under — what a Move… path is relative to. */
	rootPath: string;
	/** Among search results: the folder it is in, beside the name. */
	where?: string;
}

export function TreeNode({ entry, depth, rootPath, where }: TreeNodeProps) {
	const expanded = useFilesStore((s) => s.expanded.has(entry.path));
	const isSelected = useFilesStore((s) => s.selectedPath === entry.path);
	const toggle = useFilesStore((s) => s.toggle);
	const expand = useFilesStore((s) => s.expand);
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
	const away = useOutOfReach() !== null;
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

	// Once it could be read: one opened while the server is away is watched after it.
	useFolderWatch(entry.path, entry.isDir && expanded && childrenQuery.data !== undefined);

	// One that can't be read stays open: the reason may pass, and a drive that is
	// away says the same as a folder that is gone. That one leaves its parent's list,
	// and isn't drawn or asked for again.

	const openFile = useCallback(() => {
		setSelected(entry.path);
		const focusedId = usePaneStore.getState().focusedId;
		usePaneStore.getState().addTab(focusedId, { kind: 'artifact', path: entry.path });
	}, [entry.path, setSelected]);

	const handleClick = useCallback(() => {
		if (renaming) return;
		if (entry.isDir) toggle(entry.path);
		else if (entry.broken) setActionError(LEADS_NOWHERE);
		else openFile();
	}, [entry.isDir, entry.broken, entry.path, renaming, toggle, openFile]);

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
			const now = await renameEntry(
				entry.path,
				next,
				renaming === 'move' ? stripTrailingSlash(rootPath) : undefined
			);
			const to = inTree(rootPath, now)?.path ?? now;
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
	const dropDir = entry.isDir ? stripTrailingSlash(entry.path) : dirOf(entry.path);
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
				const now = await moveEntry(from, dropDir);
				const to = inTree(rootPath, now)?.path ?? now;
				setActionError(null);
				if (entry.isDir) expand(entry.path);
				refreshAfterMove(qc, from, to, prune);
				setSelected(to);
			} catch (err) {
				setActionError(errorText(err));
			}
		},
		[dropDir, entry.isDir, entry.path, rootPath, expand, qc, prune, setSelected]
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
		if (trashMightFollow(entry)) {
			setActionError(trashMightFollowReason());
			return;
		}
		const ok = await confirmDialog(trashQuestion(entry), { title: 'Move to Trash', kind: 'warning' });
		if (!ok) return;
		try {
			await trashEntry(entry.path);
			setActionError(null);
			prune([entry.path]);
			void qc.invalidateQueries({ queryKey: queryKeys.fs.list(dirOf(entry.path)) });
			void qc.invalidateQueries({ queryKey: FS_SEARCH_PREFIX });
		} catch (err) {
			setActionError(errorText(err));
		}
	}, [entry, prune, qc]);

	// New file / New folder: a folder row creates inside itself (opening it
	// first), a file row in its parent, which is already open.
	const beginCreate = useCallback(
		(kind: CreateKind) => {
			setActionError(null);
			if (entry.isDir) expand(entry.path);
			else if (where !== undefined) {
				// The folder it will be in isn't among the results.
				useFindStore.getState().clear();
				usePaneStore.getState().revealPath(entry.path);
			}
			const dir = entry.isDir ? entry.path : dirOf(entry.path);
			usePendingCreate.getState().begin(stripTrailingSlash(dir), kind);
		},
		[entry.isDir, entry.path, expand, where]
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

	const terminalCwd = entry.isDir ? entry.path : dirOf(entry.path);
	const copyPath = useCallback(() => {
		void copyText(entry.path);
	}, [entry.path]);

	const { data: gitStatus } = useGitStatus();
	const fileGitStatus = entry.isDir ? undefined : gitStatus?.files.get(pathKey(entry.path));
	const isDirtyFolder = entry.isDir ? gitStatus?.dirtyFolders.has(pathKey(entry.path)) : false;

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
		'files.find-in-folder': () => {
			keepFocusOnMenuClose.current = true;
			useFindStore.getState().findIn(stripTrailingSlash(entry.path));
		},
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
				disabled={entry.link || entry.broken ? linkMenuDisabled(entry) : filesMenuDisabled}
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
						className={cn(
							'gap-1.5 py-[5px] text-[13px] text-foreground',
							// Its buttons show then, and would cover the end of the name.
							entry.isDir
								? 'focus-visible:pr-[84px] data-[by-key]:pr-[84px]'
								: 'focus-visible:pr-[60px] data-[by-key]:pr-[60px]',
							dropActive && 'ring-1 ring-inset ring-ring'
						)}
						data-depth={depth}
						aria-expanded={entry.isDir ? expanded : undefined}
						draggable={!renaming && !away}
						onDragStart={onDragStart}
						onDragOver={onDragOver}
						onDragLeave={onDragLeave}
						onDrop={(e) => void onDrop(e)}
						data-drop-target={dropActive ? 'true' : undefined}
						actions={
							!renaming &&
							!away && (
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
							<Folder aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
						) : (
							<FileText aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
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
							<FileName name={entry.name} className={where ? 'max-w-[70%] shrink-0' : 'flex-1'} />
						)}
						{!renaming && where && (
							<span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{where}</span>
						)}
						{isDirtyFolder && (
							<span className="flex shrink-0 items-center" title="Holds changed files">
								<span aria-hidden className="size-1.5 rounded-full bg-[var(--achievement-mark)]" />
								<span className="sr-only">holds changed files</span>
							</span>
						)}
						{entry.broken && (
							<span
								className="ml-auto shrink-0 pl-1 text-xs text-muted-foreground"
								title="What it leads to isn’t there"
							>
								broken link
							</span>
						)}
						{fileGitStatus && !entry.broken && (
							<span
								className={cn(
									'ml-auto shrink-0 pl-1 text-xs text-muted-foreground',
									fileGitStatus === 'conflicted' && 'text-[var(--danger-text)]'
								)}
							>
								{STATUS_WORD[fileGitStatus]}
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
					<span className="min-w-0 [overflow-wrap:anywhere]">{actionError}</span>
				</div>
			)}
			{entry.isDir && expanded && (
				<div>
					{error && !away && (
						<div style={{ paddingLeft: `${Math.min(depth + 1, 10) * 12}px` }}>
							<SectionErrorRow
								message={`Couldn’t read ${entry.name}`}
								detail={error}
								onRetry={() => void childrenQuery.refetch()}
								actionLabel="Try again"
							/>
						</div>
					)}
					{pendingCreate && <CreateEntryRow dir={entry.path} kind={pendingCreate} depth={depth + 1} />}
					{!children && (!error || away) && (
						<FolderPending indent={Math.min(depth + 1, 10) * 12} />
					)}
					{children && (
						<FolderRows
							folder={stripTrailingSlash(entry.path)}
							entries={children}
							indent={Math.min(depth + 1, 10) * 12 + 8}
							row={(child) => (
								<TreeNode key={child.path} entry={child} depth={depth + 1} rootPath={rootPath} />
							)}
						/>
					)}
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

const FS_LIST_PREFIX = ['fs', 'list'] as const;

const HEADER_BUTTON =
	'rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-accent-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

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
	const away = useOutOfReach() !== null;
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
				const now = await moveEntry(from, dir);
				const to = inTree(rootPath, now)?.path ?? now;
				setDropError(null);
				refreshAfterMove(qc, from, to, prune);
				setSelected(to);
			} catch (err) {
				setDropError(errorText(err));
			}
		},
		[rootPath, qc, prune, setSelected]
	);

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

	const reload = useCallback(
		() => void qc.invalidateQueries({ queryKey: queryKeys.fs.list(rootPath) }),
		[qc, rootPath]
	);

	const displayName = baseName(rootPath) || rootPath;
	const error = rootQuery.error
		? rootQuery.error instanceof Error
			? rootQuery.error.message
			: String(rootQuery.error)
		: null;
	const entries = useMemo(
		() => (sharedFile ? [sharedFile] : rootQuery.data),
		[sharedFile, rootQuery.data]
	);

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
					<span className="truncate text-[13px] font-medium">
						{displayName}
					</span>
				</button>
				{isOpen && (
					<div className="flex shrink-0 items-center gap-0.5">
						<button
							type="button"
							aria-disabled={away || undefined}
							onClick={() => !away && beginRootCreate('file')}
							className={HEADER_BUTTON}
							title={away ? OUT_OF_REACH : `New file in ${displayName}`}
							aria-label="New file"
						>
							<FilePlus className="h-3 w-3" />
						</button>
						<button
							type="button"
							aria-disabled={away || undefined}
							onClick={() => !away && beginRootCreate('folder')}
							className={HEADER_BUTTON}
							title={away ? OUT_OF_REACH : `New folder in ${displayName}`}
							aria-label="New folder"
						>
							<FolderPlus className="h-3 w-3" />
						</button>
						<button
							type="button"
							aria-disabled={away || undefined}
							onClick={() => !away && reload()}
							className={HEADER_BUTTON}
							title={away ? OUT_OF_REACH : `Reload ${rootPath}`}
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
					{error &&
						!away &&
						(isFolderRefusal(error) ? (
							<FolderRefused folder={rootPath} />
						) : (
							<SectionErrorRow
								message={`Couldn’t read ${displayName}`}
								detail={error}
								onRetry={() => void rootQuery.refetch()}
								actionLabel="Try again"
							/>
						))}
					{!entries && (!error || away) && <FolderPending indent={0} />}
					{dropError && (
						<div role="alert" className="flex items-start gap-1 px-3 py-1 text-xs text-destructive">
							<AlertCircle className="h-3 w-3 shrink-0 mt-0.5" />
							<span className="truncate" title={dropError}>
								{dropError}
							</span>
						</div>
					)}
					{pendingCreate && <CreateEntryRow dir={rootPath} kind={pendingCreate} depth={0} />}
					{entries && (
						<FolderRows
							folder={stripTrailingSlash(rootPath)}
							entries={entries}
							indent={8}
							row={(entry) => (
								<TreeNode key={entry.path} entry={entry} depth={0} rootPath={rootPath} />
							)}
						/>
					)}
				</div>
			)}
		</>
	);
}

/** The `files-view` menu (G-ACTIONS §1.3): the Files section's own rows in its
 *  "⋯". Mounted only while that is open. */
export function FilesOptions() {
	const showHidden = useFilesStore((s) => s.showHidden);
	const showIgnored = useFilesStore((s) => s.showIgnored);
	const setShowHidden = useFilesStore((s) => s.setShowHidden);
	const setShowIgnored = useFilesStore((s) => s.setShowIgnored);
	const project = useShellStore((s) => s.activeProject);
	const root = isOneFileShare() ? null : (project?.root_path ?? null);
	const handlers: Record<string, () => void> = {
		'explorer.toggle-hidden': () => setShowHidden(!showHidden),
		'files.toggle-ignored': () => setShowIgnored(!showIgnored),
	};
	if (project && root) {
		handlers['files.open-as-artifact-grid'] = () => void openArtifactGrid(project.id, root);
	}
	return (
		<DropdownMenuRows
			menuId="files-view"
			handlers={handlers}
			builtinsNeedHandler
			labels={{
				'files.toggle-ignored': 'Show ignored folders',
				'files.open-as-artifact-grid': 'View folder as a grid',
			}}
			icons={FILES_MENU_ICONS}
			checked={{ 'explorer.toggle-hidden': showHidden, 'files.toggle-ignored': showIgnored }}
		/>
	);
}

/** What git says of a file, in a word. */
const STATUS_WORD: Record<GitFileStatus, string> = {
	modified: 'edited',
	staged: 'staged',
	untracked: 'new',
	conflicted: 'conflict',
};

/** The files are there; what changed in them isn't known, or not any more. */
export function GitProblem() {
	const git = useGitStatus();
	// Git is read every few seconds. Between two failures the query waits again and
	// has no error; the message stays as it is, or it would be read out each time.
	const last = useRef<unknown>(null);
	if (git.isSuccess) last.current = null;
	else if (git.isError) last.current = git.error;
	if (last.current === null) return null;

	const said = errorText(last.current);
	const trouble = gitTrouble(said);
	if (trouble.kind === 'quiet') return null;
	if (trouble.kind === 'never') {
		return (
			<SectionErrorRow
				tone="info"
				message="What changed isn’t shown here"
				detail={trouble.why}
				reason={said}
			/>
		);
	}
	const at = git.dataUpdatedAt
		? new Date(git.dataUpdatedAt).toLocaleTimeString(undefined, {
				hour: '2-digit',
				minute: '2-digit',
			})
		: null;
	return (
		<SectionErrorRow
			message="Couldn’t read git changes"
			detail={
				at
					? `Files may have changed. The last check was at ${at}.`
					: 'Which files changed isn’t known.'
			}
			reason={said}
			onRetry={() => void git.refetch()}
			actionLabel="Try again"
		/>
	);
}

/** Beside the heading while the server is away: when what is shown was true. */
export function useFilesAsOf(): number | null {
	const since = useOutOfReach();
	const read = useQueryClient().getQueriesData({ queryKey: FS_LIST_PREFIX });
	return read.some(([, data]) => data !== undefined) ? since : null;
}

export function FilesSection(_ctx: { projectId: string }) {
	const away = useOutOfReach() !== null;
	const qc = useQueryClient();
	// Back again: what is open is read again, whether its watch comes back or not.
	const wasAway = useRef(false);
	useEffect(() => {
		if (wasAway.current && !away) void qc.invalidateQueries({ queryKey: FS_LIST_PREFIX });
		wasAway.current = away;
	}, [away, qc]);

	const activeProject = useShellStore((s) => s.activeProject);
	const {
		roots,
		shouldFallbackToHome,
		loading: rootsLoading,
		effectiveHome,
		isAllowed,
		status,
	} = useProjectRoots();

	const hydrated = useFilesStore((s) => s.hydrated);
	const hydrate = useFilesStore((s) => s.hydrate);
	const expandedRoot = useFilesStore((s) => s.expandedRoot);
	const setExpandedRoot = useFilesStore((s) => s.setExpandedRoot);
	const reveal = useFilesStore((s) => s.reveal);
	const storedScrollTop = useFilesStore((s) => s.scrollTop);
	const setScrollTop = useFilesStore((s) => s.setScrollTop);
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
		for (const root of roots) {
			// The folders between; the root itself opens with `expandedRoot`.
			const at = inTree(root, path);
			if (!at) continue;
			reveal(root, at.folders, at.path);
			return;
		}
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
			{!changed && changedRoot && <GitProblem key={changedRoot} />}
			{/* Kept while "Changed" shows, so the tree comes back as it was. */}
			<div
				ref={scrollerRef}
				onScroll={onScroll}
				hidden={changed}
				className={cn('min-h-0 flex-1 overflow-y-auto overflow-x-hidden', changed && 'hidden')}
			>
				{rootsLoading ? (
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
							heading="This project has no folder yet"
							body="Its files show here once it has one."
							action={{
								label: 'Choose a folder…',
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
