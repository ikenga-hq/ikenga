// Saved copies: what a revert took out, the space it uses, and the way back.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { personOnly } from '@/lib/person-only';
import { queryKeys } from '@/lib/query-keys';
import { formatRelativeTime } from '@/lib/relative-time';
import { changesCopies, changesDeleteCopies, type SavedCopy } from '@/lib/tauri-cmd';
import { onDay } from '@/lib/work-lists/words';
import { AskDialog } from './ask-dialog';
import { Empty, Notice, SmallButton } from './bits';
import { DetailHead, Failed, Reading } from './detail';
import { filesWord, sizeWords, splitPath } from './model';
import { errorText, type WhoLooks } from './use-changes';

const WHY: Record<SavedCopy['why'], string> = {
	revert: 'Reverted',
	staged: 'Was ticked, then replaced',
	overtaken: 'Replaced by something newer during a revert',
	swapped: 'Was in use, before another version took its place',
	restored: 'Replaced by an earlier version',
	undo: 'Replaced by an undo that didn’t finish',
	interrupted: 'Left by a revert that was interrupted',
};

const DAY_MS = 86_400_000;
/** As the host does (`copies.rs`), which says the day of each. */
const KEEP_DAYS = 60;

export function CopiesDetail({
	root,
	who,
	onRestore,
	keep,
	disabled,
	onBack,
	onClose,
}: {
	root: string;
	who: WhoLooks;
	/** Absent for someone who can only look. */
	onRestore: ((copy: SavedCopy) => void) | null;
	/** Why these can't be deleted, or `null` when they can. */
	keep: string | null;
	disabled?: boolean;
	onBack: () => void;
	onClose: () => void;
}) {
	const q = useQuery({
		queryKey: queryKeys.changes.copies(root),
		queryFn: () => changesCopies(root),
		retry: false,
	});
	const qc = useQueryClient();
	const [asked, setAsked] = useState<SavedCopy[] | null>(null);
	const [failed, setFailed] = useState<string | null>(null);
	const all = q.data ?? [];
	/** Their contents are on disk again, or were. */
	const back = all.filter((c) => c.restoredAt !== null);
	const total = all.reduce((n, c) => n + c.bytes, 0);
	const remove = async (copies: SavedCopy[]) => {
		setAsked(null);
		setFailed(null);
		try {
			const left = await changesDeleteCopies(
				root,
				copies.map((c) => c.id)
			);
			qc.setQueryData(queryKeys.changes.copies(root), left);
		} catch (e) {
			setFailed(errorText(e));
			void q.refetch();
		}
	};
	return (
		<>
			<DetailHead onBack={onBack}>
				<h2 className="font-medium text-foreground">Saved copies</h2>
				{all.length > 0 && (
					<span className="min-w-0 truncate text-xs tabular-nums text-muted-foreground">
						{all.length}, {sizeWords(total)} in all
					</span>
				)}
				<span className="ml-auto flex shrink-0 gap-2">
					{keep === null && back.length > 0 && back.length < all.length && (
						<SmallButton quiet disabled={disabled} onClick={() => setAsked(back)}>
							Delete those put back…
						</SmallButton>
					)}
					{keep === null && all.length > 0 && (
						<SmallButton disabled={disabled} onClick={() => setAsked(all)}>
							<Trash2 aria-hidden className="size-3.5" />
							Delete all…
						</SmallButton>
					)}
					<SmallButton quiet onClick={onClose}>
						Close
					</SmallButton>
				</span>
			</DetailHead>
			<div className="min-h-0 flex-1 overflow-y-auto border-t border-border">
				{failed && (
					<div className="p-3.5">
						<Notice kind="danger" title="Couldn’t delete that copy">
							{failed}
						</Notice>
					</div>
				)}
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
					<>
						{/* An older host keeps them for good, and says nothing of it. */}
						{q.data[0]?.until && (
							<p className="px-3.5 pt-3 text-xs text-muted-foreground">
								Copies are deleted by themselves after {KEEP_DAYS} days.
							</p>
						)}
						{keep && <p className="px-3.5 pt-3 text-xs text-muted-foreground">{keep}</p>}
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
												{WHY[c.why]}, {formatRelativeTime(c.at, Date.now())}
												{c.who.length > 0 && `, changed by ${who.nameOf(c.who)}`},{' '}
												{sizeWords(c.bytes)}
												{c.until - Date.now() < 7 * DAY_MS &&
													`, will be deleted ${onDay(c.until, Date.now())}`}
											</p>
										</div>
										{c.restoredAt ? (
											<span className="shrink-0 text-xs text-muted-foreground">
												Already put back
											</span>
										) : (
											onRestore && (
												<SmallButton
													{...(c.why === 'swapped' ? personOnly : {})}
													disabled={disabled}
													aria-label={`Put back ${filesWord(c.files.length)}: ${names.join(', ')}`}
													onClick={() => onRestore(c)}
												>
													Put back
												</SmallButton>
											)
										)}
										{keep === null && (
											<SmallButton
												disabled={disabled}
												aria-label={`Delete the copy of ${names.join(', ')}`}
												onClick={() => setAsked([c])}
											>
												<Trash2 aria-hidden className="size-3.5" />
												Delete…
											</SmallButton>
										)}
									</li>
								);
							})}
						</ul>
					</>
				)}
			</div>
			<AskDialog
				title={
					asked &&
					(asked.length === 1
						? `Delete the copy of ${filesWord(asked[0]?.files.length ?? 0)}?`
						: asked.every((c) => c.restoredAt !== null)
							? `Delete the ${asked.length} copies that were put back?`
							: `Delete all ${asked.length} copies?`)
				}
				act={asked?.length === 1 ? 'Delete copy' : `Delete ${asked?.length ?? 0} copies`}
				onAct={() => asked && void remove(asked)}
				onCancel={() => setAsked(null)}
			>
				{asked?.length === 1 && (
					<p className="max-h-48 overflow-y-auto whitespace-pre-line font-mono [overflow-wrap:anywhere]">
						{asked[0]?.files.join('\n')}
					</p>
				)}
				<p className="text-muted-foreground">
					It can’t be undone. What you reverted then can’t be put back. Your files stay as they are
					now.
				</p>
			</AskDialog>
		</>
	);
}
