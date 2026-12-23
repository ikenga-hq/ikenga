// Settings › Storage and backup: the space saved copies of reverted files use,
// by folder. Each can be looked through and deleted here, as in the project's
// Changes tab. A folder that is gone has no such tab.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { queryKeys } from '@/lib/query-keys';
import {
	type CopiesOf,
	changesCopies,
	changesCopiesEverywhere,
	changesDeleteCopies,
	changesDeleteLeftCopies,
} from '@/lib/tauri-cmd';
import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';
import { dayAndTime } from '@/lib/work-lists/words';
import { sizeWords } from '@/shell/changes/model';
import { errorText, SettingsRow } from '@/shell/settings/section';

const copies = (n: number) => `${n} saved ${n === 1 ? 'copy' : 'copies'}`;

const FOR_GOOD = 'This can’t be undone: what was reverted then can’t be put back.';

export function SavedCopiesRow() {
	const q = useQuery({
		queryKey: queryKeys.changes.everywhere,
		queryFn: changesCopiesEverywhere,
		retry: false,
	});
	const all = q.data ?? [];
	const sum = (k: 'copies' | 'bytes') => all.reduce((n, c) => n + c[k], 0);
	const days = all[0]?.keepDays;
	return (
		<>
			<SettingsRow
				label="Saved copies of reverted files"
				anchor="saved-copies"
				desc={
					q.isPending
						? 'Measuring…'
						: q.isError
							? `Couldn’t measure them: ${errorText(q.error)}`
							: all.length === 0
								? 'No copies kept.'
								: `${copies(sum('copies'))}, ${sizeWords(sum('bytes'))}.${
										days ? ` They are deleted by themselves after ${days} days.` : ''
									}`
				}
			/>
			{all.map((c) => (
				<FolderRow key={c.root} of={c} />
			))}
		</>
	);
}

function FolderRow({ of }: { of: CopiesOf }) {
	const qc = useQueryClient();
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<string | null>(null);
	const list = useQuery({
		queryKey: queryKeys.changes.copies(of.root),
		queryFn: () => changesCopies(of.root),
		enabled: open,
		retry: false,
	});

	async function remove(title: string, about: string, act: () => Promise<unknown>) {
		const ok = await confirmDialog(`${about}${FOR_GOOD}`, {
			title,
			kind: 'warning',
			okLabel: 'Delete',
		});
		if (!ok) return;
		setBusy(true);
		setFailed(null);
		try {
			await act();
		} catch (e) {
			setFailed(errorText(e));
		}
		setBusy(false);
		void qc.invalidateQueries({ queryKey: queryKeys.changes.everywhere });
		void qc.invalidateQueries({ queryKey: queryKeys.changes.copies(of.root) });
	}
	const removeAll = () =>
		remove(
			`Delete its ${copies(of.copies)}?`,
			of.gone
				? `${of.root} isn’t there any more. It may be deleted, moved, or on a disk that isn’t connected. `
				: '',
			async () =>
				of.gone
					? changesDeleteLeftCopies(of.root)
					: changesDeleteCopies(
							of.root,
							(await changesCopies(of.root)).map((c) => c.id)
						)
		);

	return (
		<>
			<SettingsRow
				label={
					of.gone ? 'From a folder that isn’t there' : (of.root.split(/[\\/]/).pop() ?? of.root)
				}
				desc={
					<>
						{copies(of.copies)}, {sizeWords(of.bytes)}
						<span className="block font-mono">{of.root}</span>
					</>
				}
			>
				<span className="flex gap-2">
					{!of.gone && (
						<Button
							variant="ghost"
							size="sm"
							aria-expanded={open}
							aria-label={`${open ? 'Hide' : 'Show'} the saved copies from ${of.root}`}
							onClick={() => setOpen((v) => !v)}
						>
							{open ? 'Hide' : 'Show'}
						</Button>
					)}
					<Button
						variant="outline"
						size="sm"
						disabled={busy}
						aria-label={`Delete the saved copies from ${of.root}`}
						onClick={() => void removeAll()}
					>
						Delete all…
					</Button>
				</span>
			</SettingsRow>
			{open && (
				<ul
					aria-label={`Saved copies from ${of.root}`}
					className="m-0 list-none divide-y divide-border-soft py-0 pl-8 pr-4"
				>
					{list.isPending && <li className="py-2 text-xs text-muted-foreground">Reading…</li>}
					{list.isError && (
						<li role="alert" className="py-2 text-xs text-[var(--danger-text)]">
							Couldn’t read them: {errorText(list.error)}
						</li>
					)}
					{list.data?.map((c) => (
						<li key={c.id} className="flex items-center gap-3 py-2 text-[13px]">
							<span className="min-w-0 flex-1">
								<span title={c.files.join('\n')} className="block truncate font-mono">
									{c.files.join(', ')}
								</span>
								<span className="text-xs text-muted-foreground">
									{dayAndTime(c.at, Date.now())}, {sizeWords(c.bytes)}
								</span>
							</span>
							<Button
								variant="outline"
								size="sm"
								disabled={busy}
								aria-label={`Delete the copy of ${c.files.join(', ')}`}
								onClick={() =>
									void remove('Delete this copy?', `${c.files.join(', ')}. `, () =>
										changesDeleteCopies(of.root, [c.id])
									)
								}
							>
								Delete…
							</Button>
						</li>
					))}
				</ul>
			)}
			{failed && (
				<p role="alert" className="m-0 px-4 py-2 text-xs text-[var(--danger-text)]">
					Couldn’t delete them: {failed}
				</p>
			)}
		</>
	);
}
