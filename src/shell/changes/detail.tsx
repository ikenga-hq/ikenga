// The right side: one file's changes part by part, a commit, or saved copies.

import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import type { ReactNode } from 'react';
import { queryKeys } from '@/lib/query-keys';
import { formatRelativeTime } from '@/lib/relative-time';
import {
	type ChangePart,
	changesCopies,
	changesFile,
	changesShowCommit,
	type SavedCopy,
} from '@/lib/tauri-cmd';
import { Empty, Lines, Notice, SmallButton, Tick } from './bits';
import { filesWord, lockWords, partName, type Row, splitPath } from './model';
import { errorText, type WhoLooks } from './use-changes';

export function DetailHead({ children, onBack }: { children: ReactNode; onBack: () => void }) {
	return (
		<div className="flex min-h-9 shrink-0 items-center gap-2.5 bg-[var(--bg-surface)] py-1 pl-3.5 pr-2 text-[13px]">
			<SmallButton
				quiet
				onClick={onBack}
				aria-label="Back to the list"
				className="-ml-2 px-1.5 @min-[44rem]/changes:hidden"
			>
				<ArrowLeft aria-hidden className="h-4 w-4" />
			</SmallButton>
			{children}
		</div>
	);
}

function PathName({ path }: { path: string }) {
	const [dir, name] = splitPath(path);
	return (
		<span title={path} className="min-w-0 truncate font-mono text-foreground">
			<span className="text-muted-foreground">{dir}</span>
			{name}
		</span>
	);
}

const lineCount = (added: number | null, removed: number | null) =>
	[added ? `+${added}` : null, removed ? `−${removed}` : null].filter(Boolean).join(' ');

function Reading() {
	return (
		<div role="status" className="flex flex-col gap-2.5 p-4">
			<span className="sr-only">Reading…</span>
			{[60, 80, 45].map((w) => (
				<span
					key={w}
					aria-hidden
					className="h-3 animate-pulse rounded bg-[var(--bg-raised)] motion-reduce:animate-none"
					style={{ width: `${w}%` }}
				/>
			))}
		</div>
	);
}

function Failed({ what, error, retry }: { what: string; error: unknown; retry: () => void }) {
	return (
		<div className="p-3.5">
			<Notice
				kind="danger"
				title={what}
				actions={<SmallButton onClick={retry}>Try again</SmallButton>}
			>
				{errorText(error)}
			</Notice>
		</div>
	);
}

export function FileDetail({
	root,
	row,
	who,
	acts,
	disabled,
	onOpen,
	onBack,
}: {
	root: string;
	row: Row;
	who: WhoLooks;
	acts: {
		tick: (row: Row, on: boolean) => void;
		revert: (row: Row) => void;
	} | null;
	disabled?: boolean;
	onOpen: (path: string) => void;
	onBack: () => void;
}) {
	const { file } = row;
	const q = useQuery({
		queryKey: queryKeys.changes.file(root, file.path, file.seen),
		queryFn: () => changesFile(root, file.path),
		staleTime: Number.POSITIVE_INFINITY,
		// The lines stay up while a tick re-reads them.
		placeholderData: (was) => (was?.file.path === file.path ? was : undefined),
		retry: false,
	});
	const locked = lockWords(file);
	const rowsOf = new Map(q.data?.file.parts.map((p) => [p.id, p.rows ?? []]));
	const partRow = (p: ChangePart): Row => ({ ...row, parts: file.byPart ? [p] : null });
	return (
		<>
			<DetailHead onBack={onBack}>
				<PathName path={file.path} />
				<span className="shrink-0 text-xs tabular-nums text-muted-foreground">
					{lineCount(file.added, file.removed)}
				</span>
				<span className="ml-auto flex shrink-0 gap-2">
					{file.kind !== 'removed' && file.kind !== 'repository' && file.kind !== 'submodule' && (
						<SmallButton onClick={() => onOpen(file.path)}>Open file</SmallButton>
					)}
					{acts && !file.lock && (
						<SmallButton
							quiet
							disabled={disabled}
							onClick={() => acts.revert({ ...row, parts: null })}
						>
							{file.kind === 'removed' ? 'Bring it back' : 'Revert file'}
						</SmallButton>
					)}
				</span>
			</DetailHead>
			<div className="min-h-0 flex-1 overflow-y-auto border-t border-border">
				{(locked || file.differs || file.opaque) && (
					<div className="flex flex-col gap-2 p-3.5">
						{locked && <Notice kind="plain" title={locked} />}
						{file.differs && !locked && (
							<Notice kind="plain" title="What’s ticked isn’t what’s on disk">
								An earlier version of this file is in the next commit. Tick it to use the one on
								disk; the earlier one goes to Saved copies.
							</Notice>
						)}
						{file.opaque && (
							<p className="text-[13px] text-muted-foreground">
								{file.opaque === 'binary'
									? 'This isn’t text, so there are no lines to show.'
									: 'This file is over 1 MB, so its lines aren’t shown.'}
							</p>
						)}
					</div>
				)}
				{q.isPending ? (
					<Reading />
				) : q.isError ? (
					<Failed what="Couldn’t read this change" error={q.error} retry={() => void q.refetch()} />
				) : (
					file.parts.map((p) => {
						const name =
							file.kind === 'new' ? 'New file' : file.kind === 'removed' ? 'Removed' : partName(p);
						const rows = rowsOf.get(p.id);
						return (
							<section key={p.id} aria-label={name} data-change-part={p.id}>
								<div className="flex min-h-9 items-center gap-2.5 border-border bg-[var(--bg-surface)] py-1 pl-3.5 pr-2 text-[13px] [section+section>&]:border-t">
									{acts && file.byPart && (
										<Tick
											aria-label={`${name} in the next commit`}
											state={p.ticked ? 'in' : 'out'}
											disabled={disabled}
											onTick={(on) => acts.tick(partRow(p), on)}
										/>
									)}
									<h3 className="shrink-0 font-medium text-foreground">{name}</h3>
									<span className="min-w-0 truncate text-muted-foreground">
										{p.who.length ? `by ${who.nameOf(p.who)}` : 'not known who'}
									</span>
									<span className="ml-auto flex shrink-0 items-center gap-2">
										{file.byPart && !p.ticked && (
											<span className="text-xs text-muted-foreground">Left out</span>
										)}
										{acts && file.byPart && (
											<SmallButton
												quiet
												disabled={disabled}
												aria-label={`Revert ${name.charAt(0).toLowerCase()}${name.slice(1)}`}
												onClick={() => acts.revert(partRow(p))}
											>
												Revert
											</SmallButton>
										)}
									</span>
								</div>
								{rows && rows.length > 0 && <Lines rows={rows} label={`${name} of ${file.path}`} />}
							</section>
						);
					})
				)}
				{q.data && q.data.hiddenRows > 0 && (
					<p className="p-3.5 text-[13px] text-muted-foreground">
						{q.data.hiddenRows.toLocaleString()} more lines aren’t shown. Open the file to see them.
					</p>
				)}
			</div>
		</>
	);
}

export function CommitDetail({
	root,
	oid,
	onBack,
	onClose,
}: {
	root: string;
	oid: string;
	onBack: () => void;
	onClose: () => void;
}) {
	const q = useQuery({
		queryKey: queryKeys.changes.commit(root, oid),
		queryFn: () => changesShowCommit(root, oid),
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	return (
		<>
			<DetailHead onBack={onBack}>
				<span className="text-foreground">
					Commit <span className="font-mono">{oid.slice(0, 7)}</span>
				</span>
				{q.data && (
					<span className="min-w-0 truncate text-xs text-muted-foreground">
						{q.data.author}, {formatRelativeTime(q.data.at, Date.now())}
					</span>
				)}
				<SmallButton quiet className="ml-auto" onClick={onClose}>
					Close
				</SmallButton>
			</DetailHead>
			<div className="min-h-0 flex-1 overflow-y-auto border-t border-border">
				{q.isPending ? (
					<Reading />
				) : q.isError ? (
					<Failed what="Couldn’t read that commit" error={q.error} retry={() => void q.refetch()} />
				) : !q.data ? (
					<Empty title="That commit isn’t here any more">
						It may have been undone or replaced.
					</Empty>
				) : (
					<>
						<p className="whitespace-pre-wrap px-3.5 py-3 text-[13px] text-foreground [overflow-wrap:anywhere]">
							{q.data.message}
						</p>
						{q.data.files.map((f) => (
							<section key={f.path} aria-label={f.path}>
								<div className="flex min-h-9 items-center gap-2.5 border-t border-border bg-[var(--bg-surface)] px-3.5 text-[13px]">
									<PathName path={f.path} />
									<span className="shrink-0 text-xs tabular-nums text-muted-foreground">
										{[f.kind === 'edited' ? null : f.kind, lineCount(f.added, f.removed) || null]
											.filter(Boolean)
											.join(', ')}
									</span>
								</div>
								{f.rows.length > 0 && <Lines rows={f.rows} label={`Changes to ${f.path}`} />}
							</section>
						))}
						{q.data.clipped && (
							<p className="p-3.5 text-[13px] text-muted-foreground">
								This commit is too large to show whole.
							</p>
						)}
					</>
				)}
			</div>
		</>
	);
}

export function CopiesDetail({
	root,
	who,
	onRestore,
	disabled,
	onBack,
	onClose,
}: {
	root: string;
	who: WhoLooks;
	/** Absent for someone who can only look. */
	onRestore: ((copy: SavedCopy) => void) | null;
	disabled?: boolean;
	onBack: () => void;
	onClose: () => void;
}) {
	const q = useQuery({
		queryKey: queryKeys.changes.copies(root),
		queryFn: () => changesCopies(root),
		retry: false,
	});
	return (
		<>
			<DetailHead onBack={onBack}>
				<h2 className="font-medium text-foreground">Saved copies</h2>
				<SmallButton quiet className="ml-auto" onClick={onClose}>
					Close
				</SmallButton>
			</DetailHead>
			<div className="min-h-0 flex-1 overflow-y-auto border-t border-border">
				{q.isPending ? (
					<Reading />
				) : q.isError ? (
					<Failed
						what="Couldn’t read the saved copies"
						error={q.error}
						retry={() => void q.refetch()}
					/>
				) : q.data.length === 0 ? (
					<Empty title="No saved copies">
						When you revert something here, a copy is kept so you can put it back.
					</Empty>
				) : (
					<ul className="divide-y divide-border-soft">
						{q.data.map((c) => {
							const names = c.files.map((p) => splitPath(p)[1]);
							return (
								<li key={c.id} className="flex items-center gap-3 px-3.5 py-2.5 text-[13px]">
									<div className="min-w-0 flex-1">
										<p title={c.files.join('\n')} className="truncate font-mono text-foreground">
											{names.length > 3
												? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`
												: names.join(', ')}
										</p>
										<p className="text-xs text-muted-foreground">
											{c.why === 'staged' ? 'Was ticked, then replaced' : 'Reverted'},{' '}
											{formatRelativeTime(c.at, Date.now())}
											{c.who.length > 0 && `, changed by ${who.nameOf(c.who)}`}
										</p>
									</div>
									{c.restoredAt ? (
										<span className="shrink-0 text-xs text-muted-foreground">Already put back</span>
									) : (
										onRestore && (
											<SmallButton
												disabled={disabled}
												aria-label={`Put back ${filesWord(c.files.length)}: ${names.join(', ')}`}
												onClick={() => onRestore(c)}
											>
												Put back
											</SmallButton>
										)
									)}
								</li>
							);
						})}
					</ul>
				)}
			</div>
		</>
	);
}
