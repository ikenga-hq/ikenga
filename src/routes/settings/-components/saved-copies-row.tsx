// Settings › Storage and backup: the space saved copies of reverted files use.
// A project's own copies are managed in its Changes tab. The ones whose folder
// is gone can only be cleared here.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { queryKeys } from '@/lib/query-keys';
import { changesCopiesEverywhere, changesDeleteLeftCopies } from '@/lib/tauri-cmd';
import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';
import { sizeWords } from '@/shell/changes/model';
import { errorText, SettingsRow } from '@/shell/settings/section';

const copies = (n: number) => `${n} saved ${n === 1 ? 'copy' : 'copies'}`;

export function SavedCopiesRow() {
	const qc = useQueryClient();
	const q = useQuery({
		queryKey: queryKeys.changes.everywhere,
		queryFn: changesCopiesEverywhere,
		retry: false,
	});
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<string | null>(null);
	const all = q.data ?? [];
	const gone = all.filter((c) => c.gone);
	const sum = (of: typeof all, k: 'copies' | 'bytes') => of.reduce((n, c) => n + c[k], 0);

	async function remove(root: string, n: number) {
		const ok = await confirmDialog(
			`${root} isn’t there any more. It may be deleted, moved, or on a disk that isn’t connected. This can’t be undone.`,
			{ title: `Delete its ${copies(n)}?`, kind: 'warning', okLabel: 'Delete' }
		);
		if (!ok) return;
		setBusy(true);
		setFailed(null);
		try {
			qc.setQueryData(queryKeys.changes.everywhere, await changesDeleteLeftCopies(root));
		} catch (e) {
			setFailed(errorText(e));
			void q.refetch();
		}
		setBusy(false);
	}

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
								: `${copies(sum(all, 'copies'))}, ${sizeWords(sum(all, 'bytes'))}. Delete a project’s copies in its Changes tab.`
				}
			/>
			{gone.map((c) => (
				<SettingsRow
					key={c.root}
					label="From a folder that isn’t there"
					desc={
						<>
							{copies(c.copies)}, {sizeWords(c.bytes)}
							<span className="block font-mono">{c.root}</span>
						</>
					}
				>
					<Button
						variant="outline"
						size="sm"
						disabled={busy}
						aria-label={`Delete the saved copies from ${c.root}`}
						onClick={() => void remove(c.root, c.copies)}
					>
						Delete…
					</Button>
				</SettingsRow>
			))}
			{failed && (
				<p role="alert" className="m-0 px-4 py-2 text-xs text-[var(--danger-text)]">
					Couldn’t delete them: {failed}
				</p>
			)}
		</>
	);
}
