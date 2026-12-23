// The file changed, or went missing, on disk while it was being edited. Nothing
// is written until the person picks, and both versions can stay.

import { type ReactNode, useEffect, useState } from 'react';
import { personOnly } from '@/lib/person-only';
import { onDay } from '@/lib/work-lists/words';
import { Lines, Notice, SmallButton } from '@/shell/changes/bits';
import '@/shell/changes/changes.css';
import { type Compared, compare } from '@/viewer/history/compare';
import type { Conflict } from './use-text-document';

export interface ConflictBannerProps {
	conflict: Conflict;
	mine: string;
	busy: boolean;
	/** There are changes that aren't saved. */
	dirty: boolean;
	/** Who saved the one on disk, when that is recorded: "@review". */
	who?: string | null;
	/** When, in ms. */
	at?: number | null;
	/** What each version would be called beside the file. `null`: not known yet. */
	names: { mine: string; theirs: string } | null;
	/** What to know before a copy is made. */
	warning?: ReactNode;
	/** Both as pages, where the file is one. */
	pages?: { shown: boolean; toggle: () => void };
	/** Use one, and keep the other under its name. */
	onKeepBoth: (use: 'mine' | 'theirs') => void;
	onKeepMine: () => void;
	onLoadTheirs: () => void;
	onDiscard: () => void;
}

/** A button with a file's name in it, in a narrow pane. */
export const WRAPS = 'h-auto min-h-[26px] max-w-full shrink text-left [overflow-wrap:anywhere]';

export function ConflictBanner({
	conflict,
	mine,
	busy,
	dirty,
	who = null,
	at = null,
	names,
	warning,
	pages,
	onKeepBoth,
	onKeepMine,
	onLoadTheirs,
	onDiscard,
}: ConflictBannerProps) {
	const [showDiff, setShowDiff] = useState(true);

	if (conflict.kind === 'deleted') {
		return (
			<div data-state="editor-conflict-deleted" className="shrink-0 border-b border-border p-3">
				<Notice
					kind="warn"
					title="This file was moved or deleted"
					actions={
						<>
							<SmallButton onClick={onKeepMine} disabled={busy}>
								Save it again
							</SmallButton>
							<SmallButton quiet {...personOnly} onClick={onDiscard} disabled={busy}>
								Discard my changes
							</SmallButton>
						</>
					}
				>
					Nothing of yours is lost: your changes are still here, not saved.
				</Notice>
			</div>
		);
	}

	if (!dirty) {
		return (
			<div data-state="editor-conflict" className="shrink-0 border-b border-border p-3">
				<Notice
					kind="warn"
					title={`${who ?? 'Something else'} saved this file while you had it open`}
					actions={
						<SmallButton onClick={onLoadTheirs} disabled={busy}>
							Show the new version
						</SmallButton>
					}
				>
					You haven’t changed anything. What you see here is the version before that.
				</Notice>
			</div>
		);
	}

	const theirs = who ? `${who}’s` : 'the one on disk';
	return (
		<div data-state="editor-conflict" className="shrink-0 border-b border-border p-3">
			<Notice
				kind="warn"
				title={`${who ?? 'Something else'} saved this file while you were editing`}
				actions={
					<>
						<SmallButton
							{...personOnly}
							className={WRAPS}
							onClick={() => onKeepBoth('theirs')}
							disabled={busy || !names}
						>
							Use {theirs}, keep mine{names && ` as ${names.mine}`}
						</SmallButton>
						<SmallButton
							{...personOnly}
							className={WRAPS}
							onClick={() => onKeepBoth('mine')}
							disabled={busy || !names}
						>
							Use mine, keep {theirs}
							{names && ` as ${names.theirs}`}
						</SmallButton>
						<span className="flex flex-wrap gap-x-1">
							{pages && (
								<SmallButton
									quiet
									aria-expanded={pages.shown}
									onClick={() => {
										// They say it in words, and need the room.
										setShowDiff(pages.shown);
										pages.toggle();
									}}
								>
									{pages.shown ? 'Hide both pages' : 'Show both pages'}
								</SmallButton>
							)}
							<SmallButton quiet onClick={() => setShowDiff((v) => !v)} aria-expanded={showDiff}>
								{showDiff ? 'Hide what differs' : 'Show what differs'}
							</SmallButton>
							<SmallButton quiet {...personOnly} onClick={onKeepMine} disabled={busy}>
								Overwrite with mine
							</SmallButton>
							<SmallButton quiet {...personOnly} onClick={onLoadTheirs} disabled={busy}>
								Discard mine
							</SmallButton>
						</span>
					</>
				}
			>
				{at !== null && `${sentence(onDay(at, Date.now()))}. `}
				Nothing of yours is lost: your changes are still here, not saved.
				{warning}
			</Notice>
			{showDiff && (
				<DiffPanel
					theirs={conflict.theirs}
					mine={mine}
					theirsLabel={who ? `${who}’s` : 'on disk'}
				/>
			)}
		</div>
	);
}

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The lines two versions differ in: "theirs" against "mine". */
export function DiffPanel({
	theirs,
	mine,
	theirsLabel,
	mineLabel = 'yours, not saved',
}: {
	theirs: string;
	mine: string;
	theirsLabel: string;
	mineLabel?: string;
}) {
	const [found, setFound] = useState<Compared | 'reading' | 'too-different' | 'failed'>('reading');
	useEffect(() => {
		let gone = false;
		// Not at every keystroke.
		const wait = setTimeout(() => {
			compare(theirs, mine).then(
				(r) => !gone && setFound(r ?? 'too-different'),
				() => !gone && setFound('failed')
			);
		}, 150);
		return () => {
			gone = true;
			clearTimeout(wait);
		};
	}, [theirs, mine]);

	return (
		<div data-state="editor-conflict-diff" className="pt-3 text-[13px]">
			<p className="flex flex-wrap gap-x-4 pb-1.5 text-xs text-muted-foreground">
				<span>− {theirsLabel}</span>
				<span>+ {mineLabel}</span>
			</p>
			<div className="max-h-56 overflow-y-auto border border-border">
				{typeof found === 'string' ? (
					<p role="status" className="px-3 py-2 text-muted-foreground">
						{found === 'reading'
							? 'Comparing…'
							: found === 'failed'
								? 'Couldn’t compare them.'
								: 'The two have too little in common to be compared line by line.'}
					</p>
				) : found.parts.length === 0 ? (
					<p className="px-3 py-2 text-muted-foreground">The two are the same.</p>
				) : (
					found.parts.map((rows, i) => (
						<div key={rows[0]?.n ?? i} className={i > 0 ? 'border-t border-border' : undefined}>
							<Lines rows={rows} label={`Difference ${i + 1} of ${found.parts.length}`} />
						</div>
					))
				)}
				{typeof found !== 'string' && found.clipped && (
					<p className="px-3 py-2 text-muted-foreground">There is more than can be shown here.</p>
				)}
			</div>
		</div>
	);
}
