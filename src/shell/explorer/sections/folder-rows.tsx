// The rows of one open folder. A large one is drawn a part at a time: every row costs
// the same, seen or not, and thousands of them hold up everything else.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ListRow } from '@/components/ui/list-row';
import { focusByKey } from '@/lib/focus-by-key';
import { useFilesStore } from '@/lib/shell/files-store';
import { useFindStore } from '@/lib/shell/find-store';
import type { FileEntry } from '@/lib/tauri-cmd';
import { useOutOfReach } from '@/lib/transport/out-of-reach';
import { SectionNote } from './section-empty';

/** A folder with more than this is large, and this many are added at a time. */
export const LARGE = 500;
const SLOW_MS = 2_000;

const holds = (e: FileEntry, path: string) =>
	e.path === path ||
	(e.isDir && path.startsWith(e.path) && /[\\/]/.test(path[e.path.length] ?? ''));

export function FolderRows({
	folder,
	entries,
	indent,
	row,
}: {
	folder: string;
	/** In the order they are shown, without those the options leave out. */
	entries: readonly FileEntry[];
	indent: number;
	row: (entry: FileEntry) => React.ReactNode;
}) {
	const [shown, setShown] = useState(LARGE);
	const away = useOutOfReach() !== null;
	const rows = useRef<HTMLDivElement>(null);
	const firstNew = useRef<number | null>(null);
	// The one that is open or was just made is here, wherever it is in the order.
	const beyond = useFilesStore(({ selectedPath: at }) =>
		at && entries.length > shown
			? (entries.find((e, i) => i >= shown && holds(e, at)) ?? null)
			: null
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: once the new ones are drawn
	useLayoutEffect(() => {
		if (firstNew.current === null) return;
		const added = rows.current?.children[firstNew.current];
		firstNew.current = null;
		focusByKey(added?.querySelector<HTMLElement>('[data-list-row]') ?? undefined);
	}, [shown]);

	const left = entries.length - shown;
	return (
		<>
			<div ref={rows}>
				{entries.slice(0, shown).map(row)}
				{beyond && row(beyond)}
			</div>
			{left > 0 && (
				<>
					<ListRow
						size="sm"
						indent={indent + 18}
						onActivate={() => {
							firstNew.current = shown;
							setShown(shown + LARGE);
						}}
						className="gap-2 py-[5px] text-[13px] text-foreground"
					>
						<span className="underline underline-offset-2">Show {Math.min(left, LARGE)} more</span>
						<span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
							{shown.toLocaleString()} of {entries.length.toLocaleString()}
						</span>
					</ListRow>
					{!away && (
						<ListRow
							size="sm"
							indent={indent + 18}
							onActivate={() => useFindStore.getState().findIn(folder)}
							className="py-[5px] text-[13px] text-foreground"
						>
							<span className="underline underline-offset-2">Find in this folder</span>
						</ListRow>
					)}
				</>
			)}
		</>
	);
}

/** While a folder has never been read. */
export function FolderPending({ indent }: { indent: number }) {
	const away = useOutOfReach() !== null;
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		const t = setTimeout(() => setSlow(true), SLOW_MS);
		return () => clearTimeout(t);
	}, []);
	return (
		<div style={{ paddingLeft: `${indent}px` }}>
			<SectionNote>
				{away
					? 'Can’t be read until the server is back.'
					: slow
						? 'Still reading. The folder is large, or its drive is slow.'
						: 'Reading…'}
			</SectionNote>
		</div>
	);
}
