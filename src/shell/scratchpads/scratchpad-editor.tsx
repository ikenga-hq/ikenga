// One scratchpad, written in: the page's right side and the pane tab. Both
// show the same document (`work-lists/scratchpads.ts`), which does the saving.

import { useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { type ReactNode, useEffect, useId } from 'react';
import { cn } from '@/components/ui/utils';
import { ChangedError } from '@/lib/iyke/memory';
import { isRemoteWebSession } from '@/lib/tauri-cmd';
import { toast } from '@/lib/toast';
import { confirm } from '@/lib/transport/dialog-shim';
import { useNow } from '@/lib/use-now';
import {
	addedAtEnd,
	invalidateScratchpads,
	isUnsaved,
	openPad,
	type PadDoc,
	padKey,
	removePad,
	resolvePad,
	retryLoad,
	savePad,
	typeInPad,
	usePadStore,
} from '@/lib/work-lists/scratchpads';
import { errorText, onDay, plural, writerName } from '@/lib/work-lists/words';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { CouldNotRead, Notice, Reading } from '@/shell/work-lists/list';
import { NotHere } from '@/shell/work-lists/not-here';
import { FIELD } from '@/shell/work-lists/page';

/** Asks, then deletes. Resolves to whether it is gone. */
export async function askAndRemovePad(
	scope: string,
	name: string,
	readAt: number,
	unsaved: boolean
): Promise<boolean> {
	const ok = await confirm(
		`Delete the scratchpad “${name}”? ${
			unsaved ? 'What you typed and haven’t saved goes too. ' : ''
		}This can’t be undone.`,
		{ title: 'Delete scratchpad', kind: 'warning', okLabel: 'Delete', cancelLabel: 'Keep it' }
	);
	if (!ok) return false;
	try {
		await removePad(scope, name, readAt);
		return true;
	} catch (e) {
		const by = e instanceof ChangedError ? (e.current as { updated_by?: string } | null) : null;
		toast({
			label:
				e instanceof ChangedError
					? `Not deleted: ${writerName(by?.updated_by) ?? 'someone'} just changed “${name}”. Look at it, then delete it again if you still want to.`
					: `Couldn’t delete “${name}”: ${errorText(e)}`,
			variant: 'error',
		});
		return false;
	}
}

function saveWord(doc: PadDoc): string {
	if (doc.conflict || doc.save.kind === 'failed') return 'Not saved';
	if (doc.save.kind === 'saving') return 'Saving…';
	if (isUnsaved(doc)) return 'Not saved yet';
	return doc.version === 0 ? 'Nothing written yet' : 'Saved';
}

function ConflictNotice({ id, doc, now }: { id: string; doc: PadDoc; now: number }) {
	const theirs = doc.conflict?.theirs;
	if (!doc.conflict) return null;
	if (!theirs) {
		return (
			<Notice
				tone="warn"
				title="This scratchpad was deleted while you were typing"
				actions={
					<>
						<PanelButton kind="outline" onClick={() => resolvePad(id, 'mine')}>
							Keep mine
						</PanelButton>
						<PanelButton kind="quiet" onClick={() => resolvePad(id, 'theirs')}>
							Leave it deleted
						</PanelButton>
					</>
				}
			>
				Your words are still here. Keeping them stores the scratchpad again.
			</Notice>
		);
	}
	const by = writerName(theirs.updated_by);
	// Also "you": another window of yours.
	const who = by && by !== 'you' ? by : null;
	const added = addedAtEnd(doc.base, theirs.body);
	const lines = added?.split('\n').filter((l) => l.trim() !== '').length ?? 0;
	const at = onDay(theirs.updated_at, now);
	return (
		<>
			<Notice
				tone="warn"
				title={
					who
						? `${who} ${added && lines > 0 ? `added ${plural(lines, 'line')}` : 'changed this'} while you were typing`
						: 'This scratchpad changed while you were typing'
				}
				actions={
					<>
						<PanelButton kind="primary" onClick={() => resolvePad(id, 'both')}>
							Keep both
						</PanelButton>
						<PanelButton kind="outline" onClick={() => resolvePad(id, 'mine')}>
							Keep mine
						</PanelButton>
						<PanelButton kind="outline" onClick={() => resolvePad(id, 'theirs')}>
							{who ? `Keep ${who}’s` : 'Keep theirs'}
						</PanelButton>
					</>
				}
			>
				Nothing is overwritten. Saving waits until you choose.{' '}
				{added
					? 'Keep both puts the new lines under yours.'
					: 'Keep both puts the other text under yours.'}
			</Notice>
			<section
				aria-label="The other text"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable by keyboard
				tabIndex={0}
				className="max-h-48 shrink-0 overflow-y-auto rounded-[var(--radius-md)] bg-[var(--live-wash)] px-3 py-2 text-[13px] leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
			>
				<p className="text-xs text-[var(--live-text)]">
					{added ? 'Added' : 'Written'} by {who ?? 'someone else'}, {at}
				</p>
				<p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
					{(added ?? theirs.body).trim() || '(empty)'}
				</p>
			</section>
		</>
	);
}

export function ScratchpadEditor({
	scope,
	name,
	back,
	focus = false,
	onGone,
}: {
	scope: string;
	name: string;
	/** Shown before the name where the editor took the list's place. */
	back?: ReactNode;
	focus?: boolean;
	onGone?: () => void;
}) {
	const id = padKey(scope, name);
	const label = useId();
	const qc = useQueryClient();
	const now = useNow(30_000);
	const doc = usePadStore((s) => s.docs[id]);
	const here = !isRemoteWebSession();
	useEffect(() => (here ? openPad(scope, name) : undefined), [scope, name, here]);

	if (!here) {
		return (
			<div className="p-5">
				<NotHere what="Scratchpads" />
			</div>
		);
	}
	const ready = doc?.load === 'ready';
	return (
		<section
			aria-labelledby={label}
			data-scratchpad={name}
			className="flex h-full min-h-0 min-w-0 flex-col gap-3 bg-background p-5"
		>
			<div className="flex min-h-8 shrink-0 items-center gap-2">
				{back}
				<h2
					id={label}
					className="min-w-0 flex-1 truncate text-base font-semibold text-foreground"
					title={name}
				>
					{name}
				</h2>
				{ready && (
					<>
						<span role="status" className="shrink-0 text-xs text-muted-foreground">
							{saveWord(doc)}
						</span>
						<PanelButton
							kind="quiet"
							disabled={doc.version === 0}
							aria-label={`Delete ${name}`}
							onClick={() =>
								void askAndRemovePad(scope, name, doc.version, isUnsaved(doc)).then((gone) => {
									void invalidateScratchpads(qc, scope);
									if (gone) onGone?.();
								})
							}
						>
							<Trash2 aria-hidden className="h-4 w-4" />
						</PanelButton>
					</>
				)}
			</div>

			{(!doc || doc.load === 'loading') && <Reading what={name} />}
			{doc?.load === 'failed' && (
				<CouldNotRead
					what="Couldn’t read this scratchpad"
					why={doc.loadError}
					now={now}
					onRetry={() => void retryLoad(id)}
				/>
			)}
			{doc?.load === 'missing' && (
				<Notice tone="plain" title="This scratchpad was deleted">
					If it is written again, it shows up here.
				</Notice>
			)}
			{ready && (
				<>
					<ConflictNotice id={id} doc={doc} now={now} />
					{!doc.conflict && doc.save.kind === 'failed' && (
						<Notice
							tone="danger"
							title="Couldn’t save this scratchpad"
							actions={
								<PanelButton kind="outline" onClick={() => void savePad(id)}>
									Try again
								</PanelButton>
							}
						>
							Your words are kept on this computer. {doc.save.why}
						</Notice>
					)}
					<textarea
						// biome-ignore lint/a11y/noAutofocus: it was just picked to write in
						autoFocus={focus}
						aria-labelledby={label}
						className={cn(FIELD, 'min-h-32 flex-1 resize-none px-4 py-3 leading-relaxed')}
						value={doc.text}
						placeholder="Write anything. It saves by itself."
						spellCheck={false}
						onChange={(e) => typeInPad(id, e.target.value)}
						onBlur={() => void savePad(id)}
					/>
				</>
			)}
		</section>
	);
}
