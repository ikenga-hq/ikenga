// The copy of the page that was in use before "Use this version", and the way
// back: always as a new version.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { personOnly } from '@/lib/person-only';
import { queryKeys } from '@/lib/query-keys';
import { changesCopies, changesDeleteCopies, type SavedCopy } from '@/lib/tauri-cmd';
import { toast } from '@/lib/toast';
import { errorText, onDay, sizeText } from '@/lib/work-lists/words';
import { useMayNot } from '@/shell/automations/use-access';
import { AskDialog } from '@/shell/changes/ask-dialog';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import type { PagePlace } from './page-place';
import { copiesOf, putCopyBack } from './versions-swap';

export function KeptCopy({ place, now }: { place: PagePlace; now: number }) {
	const { root, rel } = place;
	const qc = useQueryClient();
	const mayNot = useMayNot();
	const mayNotPutBack = mayNot('page_copy_put_back');
	const mayNotDelete = mayNot('changes_delete_copies');
	const [busy, setBusy] = useState(false);
	const [asked, setAsked] = useState<SavedCopy | null>(null);
	const { data, error } = useQuery({
		queryKey: queryKeys.changes.copies(root),
		queryFn: () => changesCopies(root),
		retry: false,
	});
	const copies = copiesOf(data ?? [], rel);
	const run = async (what: () => Promise<unknown>, failed: string) => {
		setBusy(true);
		try {
			await what();
		} catch (e) {
			toast({ label: `${failed} ${errorText(e)}`, variant: 'error' });
		} finally {
			setBusy(false);
			void qc.invalidateQueries({ queryKey: queryKeys.changes.copies(root) });
			void qc.invalidateQueries({ queryKey: ['artifact-studio', 'versions'] });
		}
	};
	if (error) {
		return (
			<p role="alert" className="text-[13px] text-muted-foreground">
				Couldn’t read whether a copy of an earlier page is kept: {errorText(error)}
			</p>
		);
	}
	if (copies.length === 0) return null;
	return (
		<section aria-label="Kept copy" className="flex flex-col gap-1">
			<h3 className="text-sm font-semibold text-foreground">Kept copy</h3>
			<p className="text-xs text-muted-foreground">
				The page that was in use before another version took its place.
				{copies.length > 1 &&
					' There is more than one: a swap by a member of a shared project never deletes an older copy.'}
			</p>
			<ul className="divide-y divide-border-soft border-y border-border-soft">
				{copies.map((c) => (
					<li key={c.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2">
						<span className="min-w-0 flex-1 text-[13px] text-foreground">
							{onDay(c.at, now)}, {sizeText(c.bytes)}
						</span>
						{!mayNotPutBack && (
							<PanelButton
								{...personOnly}
								kind="outline"
								disabled={busy}
								onClick={() =>
									void run(
										async () => toast({ label: `It is back, as ${await putCopyBack(root, c)}.` }),
										'Couldn’t put it back:'
									)
								}
							>
								Put it back
							</PanelButton>
						)}
						{!mayNotDelete && (
							<PanelButton {...personOnly} kind="quiet" disabled={busy} onClick={() => setAsked(c)}>
								Delete…
							</PanelButton>
						)}
					</li>
				))}
			</ul>
			{!mayNotPutBack && (
				<p className="text-xs text-muted-foreground">
					“Put it back” makes a new version of it. Nothing is replaced.
				</p>
			)}
			<AskDialog
				title={asked && 'Delete this copy?'}
				act="Delete copy"
				onAct={() => {
					const id = asked?.id;
					setAsked(null);
					if (id) void run(() => changesDeleteCopies(root, [id]), 'Couldn’t delete it:');
				}}
				onCancel={() => setAsked(null)}
			>
				<p>It can’t be undone. The page and its versions stay as they are.</p>
			</AskDialog>
		</section>
	);
}
