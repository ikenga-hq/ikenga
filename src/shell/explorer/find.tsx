// "Find in this project": one box over the sections, for the names of files and
// folders in all of the project's folders. What it finds stands in the sections'
// place; they stay as they were behind it.

import { Search, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { FolderRefused, isFolderRefusal } from '@/components/folder-refused';
import { PanelButton } from '@/components/ui/panel-button';
import { Segmented } from '@/components/ui/segmented';
import { useFilesStore } from '@/lib/shell/files-store';
import { useFindStore } from '@/lib/shell/find-store';
import { useShellStore } from '@/lib/shell/shell-store';
import type { FileEntry } from '@/lib/tauri-cmd';
import { OUT_OF_REACH, useOutOfReach } from '@/lib/transport/out-of-reach';
import { isOneFileShare } from '@/shell/changes/use-changes';
import { fileName, orderFiles } from '@/shell/search/match';
import { FoundInside, LookInside } from './find-inside';
import { errorMessageOf, SectionErrorRow } from './section-error-row';
import { TreeNode } from './sections/files';
import { FoundSessions } from './sections/sessions';
import { inTree, partsUnder } from './sections/tree-paths';
import { useFileSearch } from './sections/use-file-search';
import { useProjectRoots } from './sections/use-project-roots';

const WAIT_MS = 200;
/** More than anyone reads; the box is there to say more. */
const MOST = 200;

/** `onDown`: from the box into what it found. */
export function FindBox({ onDown, onOpen }: { onDown: () => void; onOpen: () => void }) {
	const { text, within, asked, setText, findEverywhere } = useFindStore();
	const { roots } = useProjectRoots();
	const [typed, setTyped] = useState(text);
	const box = useRef<HTMLInputElement>(null);
	const away = useOutOfReach() !== null;

	// Cleared from elsewhere, as on a change of project.
	useEffect(() => {
		if (text === '') setTyped('');
	}, [text]);
	useEffect(() => {
		const t = setTimeout(() => setText(typed.trim()), WAIT_MS);
		return () => clearTimeout(t);
	}, [typed, setText]);
	// After the menu that asked for it has closed and given the focus back.
	useEffect(() => {
		if (asked === 0) return;
		const t = setTimeout(() => box.current?.focus(), 0);
		return () => clearTimeout(t);
	}, [asked]);

	// Someone shown one file has nothing to look through.
	if (roots.length === 0 || isOneFileShare()) return null;
	const inside = within && roots.map((r) => partsUnder(r, within)).find((p) => p !== null);
	const label = within ? 'Find in this folder' : 'Find in this project';
	const clear = () => {
		setTyped('');
		setText('');
		box.current?.focus();
	};
	return (
		<search className="flex min-w-0 flex-1 flex-col gap-1.5">
			<div className="relative">
				<Search
					aria-hidden
					className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
				/>
				<input
					ref={box}
					type="text"
					value={typed}
					disabled={away}
					title={away ? OUT_OF_REACH : undefined}
					aria-label={label}
					placeholder={label}
					spellCheck={false}
					autoComplete="off"
					onChange={(e) => setTyped(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === 'Escape' && (typed || within)) {
							e.preventDefault();
							e.stopPropagation();
							if (typed) clear();
							else findEverywhere();
						} else if (e.key === 'ArrowDown') {
							e.preventDefault();
							onDown();
						} else if (e.key === 'Enter' && text && typed.trim() === text) {
							// Not what was found for the letters before.
							e.preventDefault();
							onOpen();
						}
					}}
					className="h-8 w-full text-ellipsis rounded-[var(--radius-sm)] border border-[var(--edge)] bg-background pl-8 pr-2 text-[13px] text-foreground outline-none not-placeholder-shown:pr-8 disabled:cursor-not-allowed disabled:opacity-50 placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
				/>
				{typed && (
					<button
						type="button"
						onClick={clear}
						aria-label="Clear search"
						title="Clear search"
						className="absolute right-1 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
					>
						<X aria-hidden className="size-3.5" />
					</button>
				)}
			</div>
			{within && (
				<div className="flex items-center gap-1 pl-1 text-xs text-muted-foreground">
					<span className="min-w-0 truncate" title={within}>
						Only in {inside ? inside.join('/') : fileName(within)}
					</span>
					<button
						type="button"
						onClick={findEverywhere}
						className="shrink-0 rounded px-1 text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						Whole project
					</button>
				</div>
			)}
		</search>
	);
}

export function FindResults() {
	const { within, inside, setInside } = useFindStore();
	const { roots } = useProjectRoots();
	const folders = within ? [within] : roots;
	return (
		<section aria-label="Found in this project" data-find-results="">
			<div className="px-2 pt-2">
				<Segmented
					ariaLabel="Where to look"
					items={[
						{ id: 'names', label: 'Names' },
						{ id: 'inside', label: 'Inside files' },
					]}
					value={inside ? 'inside' : 'names'}
					onValueChange={(id) => setInside(id === 'inside')}
				/>
			</div>
			{inside ? <FoundInside folders={folders} /> : <FoundNames folders={folders} />}
			<Skipped />
		</section>
	);
}

function FoundNames({ folders }: { folders: string[] }) {
	const { text, within } = useFindStore();
	const project = useShellStore((s) => s.activeProjectId);
	// How many each folder has for which text; not known while it is searched.
	const [counts, setCounts] = useState<Record<string, string>>({});
	const count = useCallback(
		(folder: string, of: string) => setCounts((c) => ({ ...c, [folder]: of })),
		[]
	);
	const none = folders.length > 0 && folders.every((f) => counts[f] === `0 ${text}`);
	return (
		<>
			{folders.map((f) => (
				<FoundIn key={f} folder={f} named={folders.length > 1} onCount={count} />
			))}
			{!within && project && <FoundSessions projectId={project} text={text} />}
			{none && <LookInside folders={folders} />}
		</>
	);
}

function FoundIn({
	folder,
	named,
	onCount,
}: {
	folder: string;
	named: boolean;
	onCount: (folder: string, of: string) => void;
}) {
	const { text, skipped } = useFindStore();
	const showHidden = useFilesStore((s) => s.showHidden) || skipped;
	const showIgnored = useFilesStore((s) => s.showIgnored) || skipped;
	const search = useFileSearch(folder, text, { showHidden, showIgnored, enabled: true });
	const found = search.data;
	const dirs = new Set(found?.folders);
	const paths = found ? orderFiles(found.matches, text) : [];
	const shown = paths.slice(0, MOST);
	const failed = search.isError && !found ? errorMessageOf(search.error) : null;
	const name = fileName(folder) || folder;
	useEffect(() => {
		if (found) onCount(folder, `${found.matches.length} ${text}`);
	}, [found, folder, text, onCount]);

	return (
		<div className="py-1">
			{named && <h3 className="m-0 truncate px-2.5 pt-1.5 text-[13px] font-semibold">{name}</h3>}
			{failed ? (
				isFolderRefusal(failed) ? (
					<FolderRefused folder={folder} />
				) : (
					<SectionErrorRow
						message={`Couldn’t search ${name}`}
						detail={failed}
						onRetry={() => void search.refetch()}
						actionLabel="Try again"
					/>
				)
			) : (
				<p role="status" className="m-0 px-2.5 py-1.5 text-xs text-muted-foreground">
					{!found ? 'Searching…' : countWords(paths.length, found.truncated, text)}
				</p>
			)}
			{shown.map((path) => {
				const here = partsUnder(folder, path)?.slice(0, -1).join('/') ?? '';
				return (
					<TreeNode
						key={path}
						entry={entryOf(inTree(folder, path)?.path ?? path, dirs.has(path))}
						depth={0}
						rootPath={folder}
						where={here}
					/>
				);
			})}
		</div>
	);
}

const entryOf = (path: string, isDir: boolean): FileEntry => ({
	path,
	name: fileName(path),
	isDir,
	size: 0,
	modifiedMs: 0,
});

function countWords(n: number, more: boolean, text: string): string {
	if (n === 0) return `No file or folder is called “${text}”.`;
	const all = more ? `More than ${n} names match` : n === 1 ? '1 name matches' : `${n} names match`;
	if (n <= MOST) return `${all}.`;
	// Cut short, the search didn't get to see which are the closest.
	return more ? `${all}. ${MOST} of them are here.` : `${all}. The closest ${MOST} are here.`;
}

/** What wasn't looked at, and the way to. */
function Skipped() {
	const { skipped, includeSkipped } = useFindStore();
	const showHidden = useFilesStore((s) => s.showHidden);
	const showIgnored = useFilesStore((s) => s.showIgnored);
	if (skipped || (showHidden && showIgnored)) return null;
	const what = [
		!showHidden && 'hidden files',
		!showIgnored && 'folders like node_modules and dist',
	].filter(Boolean);
	return (
		<div className="flex flex-col items-start gap-2 border-t border-border px-2.5 py-2.5 text-xs text-muted-foreground">
			<p className="m-0">Skipped {what.join(' and ')}.</p>
			<PanelButton kind="outline" onClick={includeSkipped}>
				Include them
			</PanelButton>
		</div>
	);
}
