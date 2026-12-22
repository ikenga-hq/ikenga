// Asks before all of someone's work goes, or before a file goes that an agent
// is still writing. One file or part that nobody is working on goes at once,
// with Undo.

import { AskDialog } from './ask-dialog';
import { filesWord, type Row, splitPath } from './model';

export interface RevertAsk {
	rows: Row[];
	/** Set when it is everything one group changed. */
	all: { name: string; known: boolean } | null;
	/** Who is still at work on it. */
	working: { name: string; ids: string[] } | null;
}

/** Files that keep other changes when only these rows go. */
export const stays = (rows: readonly Row[]) =>
	rows
		.filter((r) => r.parts && r.file.byPart && r.parts.length < r.file.parts.length)
		.map((r) => splitPath(r.file.path)[1]);

export function RevertDialog({
	ask,
	onCancel,
	onRevert,
}: {
	ask: RevertAsk | null;
	onCancel: () => void;
	onRevert: (ask: RevertAsk) => void;
}) {
	return (
		<AskDialog
			title={ask && titleOf(ask)}
			act={ask?.working ? 'Stop and revert' : `Revert ${filesWord(ask?.rows.length ?? 0)}`}
			onAct={() => ask && onRevert(ask)}
			onCancel={onCancel}
		>
			{ask?.all && <WhatGoes rows={ask.rows} />}
			{ask?.working && (
				<p className="text-muted-foreground">
					If you revert {ask.rows.length === 1 ? 'it' : 'this'} now, {ask.working.name} may write
					the same changes again. Stop {ask.working.name} first to be sure.
				</p>
			)}
			<p className="text-muted-foreground">
				{ask &&
					stays(ask.rows).length > 0 &&
					`Other changes in ${stays(ask.rows).join(', ')} stay. `}
				A copy is kept in Saved copies.
			</p>
		</AskDialog>
	);
}

function titleOf({ rows, all, working }: RevertAsk): string {
	if (all) return all.known ? `Revert everything ${all.name} changed?` : 'Revert all of these?';
	return `${working?.name} is still changing ${splitPath(rows[0]?.file.path ?? '')[1]}`;
}

function WhatGoes({ rows }: { rows: readonly Row[] }) {
	const some = stays(rows);
	return (
		<>
			<p>
				{filesWord(rows.length)} {rows.length === 1 ? 'goes' : 'go'} back to the last commit:
			</p>
			<ul className="max-h-48 overflow-y-auto pl-4">
				{rows.map((r) => {
					const name = splitPath(r.file.path)[1];
					const note =
						r.file.kind === 'new'
							? ', removed'
							: r.file.kind === 'removed'
								? ', brought back'
								: some.includes(name)
									? ', in part'
									: '';
					return (
						<li
							key={r.key}
							title={r.file.path}
							className="list-disc font-mono [overflow-wrap:anywhere]"
						>
							{name}
							{note}
						</li>
					);
				})}
			</ul>
		</>
	);
}
