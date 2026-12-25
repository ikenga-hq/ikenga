// File history: a file's commits and saved copies, what each changed, and how
// it compares with what is on disk now. `put-version.tsx` puts one
// back.

import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Archive, ChevronDown, GitCommitHorizontal, HardDrive, Save } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/components/ui/utils';
import { sessionKey, useEditingStore } from '@/lib/editing/editing-store';
import { queryKeys } from '@/lib/query-keys';
import {
	changesHistory,
	changesLastBy,
	changesVersion,
	type FileHistory,
	fsRead,
	type SavedCopy,
	type VersionContents,
} from '@/lib/tauri-cmd';
import { dayAndTime, sizeText } from '@/lib/work-lists/words';
import { Empty, Lines, SmallButton } from '@/shell/changes/bits';
import { Failed, Reading } from '@/shell/changes/detail';
import { useWho } from '@/shell/changes/use-changes';
import { decodeForEdit, MAX_EDITABLE_BYTES, NO_FILE } from '@/viewer/editing/text-document';
import '@/shell/changes/changes.css';
import { compare } from './compare';
import { useFileProject } from './file-project';
import { type Told, ToldNotice, VersionActs } from './put-version';
import { authorsOf, type HistoryRow, notText, rowsOf } from './versions';

interface VersionHistoryPanelProps {
	path: string;
	paneId?: string | null;
	/** Changes when the file does. */
	changed?: number;
	onClose: () => void;
}

export function VersionHistoryPanel(props: VersionHistoryPanelProps) {
	const at = useFileProject(props.path);
	const name = props.path.split(/[\\/]/).pop() ?? props.path;
	return (
		<section
			aria-label={`History of ${name}`}
			data-state="artifact-history"
			className="flex h-full w-full flex-col bg-background text-[13px] text-foreground"
		>
			{at ? (
				<History key={props.path} {...props} {...at} name={name} />
			) : (
				<>
					<Head name={name} onClose={props.onClose} />
					<Empty title="No history for this file">
						It isn’t in the folder of one of your projects.
					</Empty>
				</>
			)}
		</section>
	);
}

function Head({
	name,
	count,
	onClose,
	children,
}: {
	name: string;
	count?: string;
	onClose: () => void;
	children?: ReactNode;
}) {
	return (
		<div className="flex min-h-9 shrink-0 items-center gap-2 border-b border-border bg-[var(--bg-surface)] py-1 pl-3.5 pr-2">
			<h2 className="min-w-0 truncate">
				{count ? `${count} of ` : 'History of '}
				<span className="font-mono">{name}</span>
			</h2>
			<span className="ml-auto flex shrink-0 gap-1">
				{children}
				<SmallButton quiet onClick={onClose}>
					Close
				</SmallButton>
			</span>
		</div>
	);
}

function History({
	path,
	paneId,
	changed,
	onClose,
	root,
	file,
	name,
}: VersionHistoryPanelProps & { root: string; file: string; name: string }) {
	const q = useInfiniteQuery({
		queryKey: queryKeys.changes.history(root, file),
		queryFn: ({ pageParam }) => changesHistory(root, file, pageParam),
		initialPageParam: 0,
		getNextPageParam: (last, _, skip) => (last.more ? skip + PAGE : undefined),
		// A commit needn't change the file.
		refetchInterval: 15_000,
		retry: false,
	});
	const { refetch } = q;
	const seen = useRef(changed);
	useEffect(() => {
		if (seen.current === changed) return;
		seen.current = changed;
		void refetch();
	}, [changed, refetch]);

	const stash = useEditingStore((s) => s.sessions[sessionKey(path, paneId)]?.stash);
	const edit = stash && stash.draft !== stash.base ? stash : null;
	const rows = useMemo(() => (q.data ? rowsOf(q.data.pages, edit) : []), [q.data, edit]);
	const [author, setAuthor] = useState('');
	const authors = authorsOf(rows);
	const shown = rows.filter(
		(r) => author === '' || (r.kind === 'commit' && r.version.author === author)
	);
	const [picked, setPicked] = useState<string | null>(null);
	const [told, setTold] = useState<Told | null>(null);
	// One reading for what is compared and for what a restore may replace.
	const disk = useQuery({
		queryKey: [...queryKeys.changes.history(root, file), 'disk', changed],
		queryFn: () => onDisk(path),
		placeholderData: keepPreviousData,
		retry: false,
	});
	const row =
		shown.find((r) => r.id === picked) ??
		shown.find((r) => r.kind === 'commit' || r.kind === 'copy') ??
		shown[0];
	// It stays the one that is picked when newer ones come in above it: the
	// buttons act on it.
	const rowId = row?.id;
	useEffect(() => {
		if (rowId) setPicked(rowId);
	}, [rowId]);

	if (q.isPending || q.isError) {
		return (
			<>
				<Head name={name} onClose={onClose} />
				{q.isPending ? (
					<Reading />
				) : (
					<Failed
						what="Couldn’t read this file’s history"
						error={q.error}
						retry={() => void q.refetch()}
					/>
				)}
			</>
		);
	}
	const first = q.data.pages[0] as FileHistory;
	const versions = rows.filter((r) => r.kind === 'commit' || r.kind === 'copy').length;
	if (versions === 0 && !edit) {
		return (
			<>
				<Head name={name} onClose={onClose} />
				<Empty title="No earlier versions">{whyNone(first)}</Empty>
			</>
		);
	}
	return (
		<>
			<Head
				name={name}
				count={`${versions}${q.hasNextPage ? '+' : ''} ${versions === 1 && !q.hasNextPage ? 'version' : 'versions'}`}
				onClose={onClose}
			>
				{authors.length > 1 && (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<SmallButton quiet>
								<span className="max-w-40 truncate">{author || 'Everyone'}</span>
								<ChevronDown aria-hidden className="size-3.5" />
							</SmallButton>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end">
							<DropdownMenuRadioGroup value={author} onValueChange={setAuthor}>
								<DropdownMenuRadioItem value="">Everyone</DropdownMenuRadioItem>
								{authors.map((a) => (
									<DropdownMenuRadioItem key={a} value={a}>
										{a}
									</DropdownMenuRadioItem>
								))}
							</DropdownMenuRadioGroup>
						</DropdownMenuContent>
					</DropdownMenu>
				)}
			</Head>
			<Versions
				rows={shown}
				picked={row?.id}
				onPick={setPicked}
				root={root}
				file={file}
				history={first}
				changed={changed}
			>
				{q.hasNextPage && (
					<div className="p-2">
						<SmallButton
							quiet
							disabled={q.isFetchingNextPage}
							onClick={() => void q.fetchNextPage()}
						>
							{q.isFetchingNextPage ? 'Reading…' : 'Show older versions'}
						</SmallButton>
					</div>
				)}
				{q.isFetchNextPageError && (
					<p role="alert" className="px-3.5 pb-3 text-[var(--danger-text)]">
						Couldn’t read older versions.
					</p>
				)}
			</Versions>
			{told && <ToldNotice told={told} root={root} path={path} onTold={setTold} />}
			{row && (
				<Detail
					key={row.id}
					row={row}
					latest={first}
					root={root}
					file={file}
					disk={disk}
					path={path}
					onTold={setTold}
				/>
			)}
		</>
	);
}

const PAGE = 100;

function whyNone(h: FileHistory): string {
	switch (h.repo) {
		case 'none':
			return 'This project isn’t tracked with Git, which is where versions are kept.';
		case 'inside':
			return 'This project is a folder of a larger Git repository. Ikenga reads history only from a project’s own.';
		case 'yes':
			return h.uncommitted ? 'It hasn’t been committed yet.' : 'Git doesn’t track this file.';
	}
}

const COPY_WHY: Record<SavedCopy['why'], string> = {
	revert: 'Saved before its changes were reverted',
	staged: 'Saved before what was ticked was replaced',
	overtaken: 'Saved when something newer replaced it',
	swapped: 'Saved before another version took its place',
	restored: 'Saved before an earlier version was restored',
	undo: 'Saved during an undo that didn’t finish',
	interrupted: 'Left by a revert that was interrupted',
};

const ICON = { now: HardDrive, edit: Save, commit: GitCommitHorizontal, copy: Archive };

function Versions({
	rows,
	picked,
	onPick,
	root,
	file,
	history,
	changed,
	children,
}: {
	rows: readonly HistoryRow[];
	picked: string | undefined;
	onPick: (id: string) => void;
	root: string;
	file: string;
	history: FileHistory;
	changed?: number;
	children: ReactNode;
}) {
	const who = useWho();
	const last = useQuery({
		queryKey: [...queryKeys.changes.history(root, file), 'by', changed],
		queryFn: () => changesLastBy(root, file),
		enabled: history.uncommitted,
		retry: false,
	});
	const box = useRef<HTMLDivElement>(null);
	const now = Date.now();
	const words = (r: HistoryRow): { title: string; note: string; when: string | null } => {
		switch (r.kind) {
			case 'now': {
				const by = history.uncommitted && last.data ? who.nameOf([last.data.who]) : null;
				return {
					title: 'On disk now',
					note:
						history.repo !== 'yes'
							? 'As it is'
							: !history.uncommitted
								? 'As in the last commit'
								: by
									? `Saved by ${by}, not in Git yet`
									: 'Not in Git yet',
					when: by && last.data ? dayAndTime(last.data.at, now) : null,
				};
			}
			case 'edit':
				return {
					title: 'Before you started this edit',
					note: 'What your unsaved changes began with',
					when: null,
				};
			case 'copy':
				return {
					title: 'Saved copy',
					note: `${COPY_WHY[r.copy.why] ?? 'Kept by Ikenga'}${r.copy.who.length > 0 ? `, changed by ${who.nameOf(r.copy.who)}` : ''}`,
					when: dayAndTime(r.at, now),
				};
			case 'commit': {
				const v = r.version;
				const what =
					v.kind === 'removed' ? ', deleted it' : v.kind === 'renamed' ? `, was ${v.was}` : '';
				return {
					title: v.subject || 'No message',
					note: `${v.oid.slice(0, 7)}, ${v.author}${what}`,
					when: dayAndTime(r.at, now),
				};
			}
		}
	};
	const move = (by: number, from: number) => {
		const to = Math.max(0, Math.min(rows.length - 1, from + by));
		const id = rows[to]?.id;
		if (!id) return;
		onPick(id);
		box.current?.querySelectorAll<HTMLElement>('[role="option"]')[to]?.focus();
	};
	const steps: Record<string, number> = {
		ArrowDown: 1,
		ArrowUp: -1,
		Home: -rows.length,
		End: rows.length,
	};
	return (
		<div className="max-h-[45%] shrink-0 overflow-y-auto border-b border-border bg-[var(--bg-surface)]">
			<div ref={box} role="listbox" aria-label="Versions">
				{rows.map((r, i) => {
					const { title, note, when } = words(r);
					const Icon = ICON[r.kind];
					const on = r.id === picked;
					return (
						<div
							key={r.id}
							role="option"
							aria-selected={on}
							tabIndex={on ? 0 : -1}
							onClick={() => onPick(r.id)}
							onKeyDown={(e) => {
								const by = steps[e.key];
								if (by === undefined && e.key !== 'Enter' && e.key !== ' ') return;
								e.preventDefault();
								if (by === undefined) onPick(r.id);
								else move(by, i);
							}}
							className={cn(
								'flex min-h-[54px] cursor-default items-center gap-3 border-b border-[var(--border-soft)] px-3.5 py-2 outline-none last:border-b-0 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
								on
									? 'bg-[var(--bg-raised)] shadow-[inset_2px_0_0_var(--fg)]'
									: 'hover:bg-[var(--bg-raised)]'
							)}
						>
							<Icon
								aria-hidden
								strokeWidth={1.75}
								className="size-4 shrink-0 text-muted-foreground"
							/>
							<span className="flex min-w-0 flex-1 flex-col">
								<span title={title} className="truncate font-medium">
									{title}
								</span>
								<span title={note} className="truncate text-xs text-muted-foreground">
									{note}
								</span>
							</span>
							{when && (
								<span className="shrink-0 text-xs tabular-nums text-muted-foreground">{when}</span>
							)}
						</div>
					);
				})}
			</div>
			{children}
		</div>
	);
}

const NOTHING: VersionContents = { kind: 'nothing' };

interface OnDisk {
	contents: VersionContents;
	/** To write over that and nothing else. */
	print: string | null;
}

/** What is on disk now, told like any other version. */
async function onDisk(path: string): Promise<OnDisk> {
	let bytes: Uint8Array;
	let print: string | undefined;
	try {
		({ bytes, print } = await fsRead(path));
	} catch (e) {
		const why = e instanceof Error ? e.message : String(e);
		if (/not found|no such file|os error [23]\b/i.test(why)) {
			return { contents: NOTHING, print: NO_FILE };
		}
		throw e;
	}
	const text = decodeForEdit(bytes);
	return {
		contents: text.ok
			? { kind: 'text', text: text.text }
			: { kind: bytes.length > MAX_EDITABLE_BYTES ? 'large' : 'binary', size: bytes.length },
		print: print ?? null,
	};
}

const textOf = (c: VersionContents) => (c.kind === 'text' ? c.text.replace(/\r\n/g, '\n') : '');

function Detail({
	row,
	latest,
	root,
	file,
	path,
	disk,
	onTold,
}: {
	row: HistoryRow;
	latest: FileHistory;
	root: string;
	file: string;
	path: string;
	disk: { data?: OnDisk; error: unknown; isPending: boolean; refetch: () => unknown };
	onTold: (told: Told | null) => void;
}) {
	/** A saved copy has no "before": it can only be compared with now. */
	const only = row.kind === 'copy';
	const [withNow, setWithNow] = useState(only);
	const last = latest.versions[0];
	const needsDisk = withNow || row.kind === 'now';
	const q = useQuery({
		queryKey: [
			...queryKeys.changes.version(root, file, row.id),
			withNow,
			// What was committed never changes. What is on disk does.
			...(needsDisk ? [disk.data?.print, disk.error ? 'failed' : 'read', last?.oid] : []),
			...(row.kind === 'edit' ? [row.base, row.draft] : []),
		],
		queryFn: async () => {
			const [before, after] = await sides();
			const why = notText(before, sizeText) ?? notText(after, sizeText);
			if (why) return { why, result: null, gone: false };
			return {
				why: null,
				result: await compare(textOf(before), textOf(after)),
				gone: after.kind === 'nothing',
			};
		},
		enabled: !needsDisk || !disk.isPending,
		retry: false,
	});
	const now = () => {
		if (!disk.data) throw disk.error;
		return disk.data.contents;
	};
	async function sides(): Promise<[VersionContents, VersionContents]> {
		switch (row.kind) {
			case 'now': {
				const then = last
					? (
							await changesVersion(root, last.path, {
								kind: 'commit',
								oid: last.oid,
								was: last.was,
							})
						).after
					: NOTHING;
				return [then, now()];
			}
			case 'edit':
				return [
					{ kind: 'text', text: row.base },
					withNow ? now() : { kind: 'text', text: row.draft },
				];
			case 'copy': {
				const v = await changesVersion(root, file, { kind: 'copy', id: row.copy.id });
				return [v.after, now()];
			}
			case 'commit': {
				const { oid, was, path: name } = row.version;
				const v = await changesVersion(root, name, { kind: 'commit', oid, was });
				return withNow ? [v.after, now()] : [v.before ?? NOTHING, v.after];
			}
		}
	}
	const title =
		row.kind === 'commit'
			? row.version.subject || 'No message'
			: row.kind === 'copy'
				? 'Saved copy'
				: row.kind === 'edit'
					? 'Before you started this edit'
					: 'On disk now';
	const about = withNow
		? 'What changed since, up to what is on disk now'
		: row.kind === 'now'
			? last
				? 'What isn’t in Git yet'
				: 'All of it is new'
			: row.kind === 'edit'
				? 'What you have changed and not saved'
				: 'What this version changed';
	const r = q.data?.result;
	const count = r && [r.added && `+${r.added}`, r.removed && `−${r.removed}`].filter(Boolean);
	return (
		<>
			<div className="flex shrink-0 items-start gap-3 px-3.5 pb-1.5 pt-3">
				<div className="min-w-0 flex-1">
					<h3 className="text-sm font-semibold [overflow-wrap:anywhere]">{title}</h3>
					<p className="text-muted-foreground">
						{about}
						{count && count.length > 0 && <span className="tabular-nums">, {count.join(' ')}</span>}
					</p>
				</div>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto">
				{q.isPending ? (
					<Reading />
				) : q.isError ? (
					<Failed
						what="Couldn’t read this version"
						error={q.error}
						retry={() => {
							if (disk.error) void disk.refetch();
							else void q.refetch();
						}}
					/>
				) : q.data.why ? (
					<Note>{q.data.why}</Note>
				) : !r ? (
					<Note>The two have too little in common to be compared line by line.</Note>
				) : r.parts.length === 0 ? (
					<Note>{same(row, withNow)}</Note>
				) : (
					<>
						{q.data.gone && (
							<Note>
								{withNow || row.kind === 'now'
									? 'The file isn’t on disk any more.'
									: 'This version deleted the file.'}
							</Note>
						)}
						{r.parts.map((rows, i) => (
							<div key={rows[0]?.n ?? i} className={cn(i > 0 && 'border-t border-border')}>
								<Lines rows={rows} label={`Change ${i + 1} of ${r.parts.length}`} />
							</div>
						))}
						{r.clipped && <Note>There is more than can be shown here.</Note>}
					</>
				)}
			</div>
			<VersionActs
				row={row}
				root={root}
				file={file}
				path={path}
				print={disk.data?.print ?? null}
				lookOnly={latest.lookOnly !== undefined}
				onTold={onTold}
			>
				{!only && row.kind !== 'now' ? (
					<SmallButton quiet aria-pressed={withNow} onClick={() => setWithNow((v) => !v)}>
						{withNow ? 'What it changed' : 'Compare with now'}
					</SmallButton>
				) : null}
			</VersionActs>
		</>
	);
}

function same(row: HistoryRow, withNow: boolean): string {
	if (withNow || row.kind === 'now') return 'Nothing: they are the same.';
	if (row.kind === 'commit' && row.version.was) {
		return `It was renamed from ${row.version.was}. Its lines stayed the same.`;
	}
	return 'No lines: only something about the file, such as whether it can be run.';
}

const Note = ({ children }: { children: ReactNode }) => (
	<p role="status" className="px-3.5 py-3 text-muted-foreground">
		{children}
	</p>
);
