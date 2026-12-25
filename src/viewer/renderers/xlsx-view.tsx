// A workbook as tables, one sheet at a time, read-only.

import { FileProblem } from '../chrome/file-problem';
import { Opening } from '../chrome/opening';
import { useWorkbook } from '../lib/use-workbook';
import { type LoadedFile, WithFile } from '../lib/with-file';

interface XlsxViewProps {
	path: string;
}

/** The "showing first N of M rows" note, or null when everything is shown. */
export function rowCapNote(total: number, shown: number): string | null {
	if (shown >= total) return null;
	return `First ${shown.toLocaleString()} of ${total.toLocaleString()} rows`;
}

export function XlsxView({ path }: XlsxViewProps) {
	return <WithFile path={path}>{(file) => <Workbook file={file} />}</WithFile>;
}

function Workbook({ file }: { file: LoadedFile }) {
	const { names, why, stopped, sheet, table, asking, pick, more, again } = useWorkbook(file.bytes);
	const problem = (said: string) => (
		<FileProblem
			path={file.path}
			problem={{ kind: /password/i.test(said) ? 'locked' : 'broken', detail: said }}
		/>
	);

	if (stopped && why !== null) {
		return (
			<FileProblem path={file.path} problem={{ kind: 'other', detail: why }} onRetry={again} />
		);
	}
	if (why !== null) return problem(why);
	if (names === null || (table === null && names.length < 2)) return <Opening path={file.path} />;
	const rows = table && 'rows' in table ? table.rows : [];
	const note = table && 'rows' in table ? rowCapNote(table.total, rows.length) : null;

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 gap-1 overflow-x-auto border-b border-border bg-muted/20 px-2 py-1.5">
				{names.map((name, i) => (
					<button
						key={name}
						type="button"
						aria-pressed={i === sheet}
						onClick={() => pick(i)}
						className={
							i === sheet
								? 'rounded bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground'
								: 'rounded px-2.5 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground'
						}
					>
						{name}
					</button>
				))}
			</div>
			{table === null ? (
				<div className="min-h-0 flex-1">
					<Opening key={sheet} path={file.path} note={`It has ${names.length} sheets.`} />
				</div>
			) : 'why' in table ? (
				<div className="min-h-0 flex-1">{problem(table.why)}</div>
			) : (
				<div className="flex-1 overflow-auto">
					<table className="border-collapse font-mono text-[11px]">
						<tbody>
							{rows.map((row, ri) => (
								<tr key={ri} className={ri === 0 ? 'bg-muted/40 font-semibold' : ''}>
									<td className="sticky left-0 border border-border bg-muted/30 px-2 py-1 text-right text-muted-foreground tabular-nums">
										{ri + 1}
									</td>
									{row.map((cell, ci) => (
										<td key={ci} className="border border-border px-2 py-1 align-top whitespace-pre">
											{cell === null || cell === undefined ? '' : String(cell)}
										</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			{note && (
				<div
					data-state="xlsx-row-cap"
					className="flex shrink-0 items-center gap-3 border-t border-border bg-muted/20 px-3 py-1.5 text-xs text-muted-foreground"
				>
					{note}
					<button
						type="button"
						className="rounded-[var(--radius-sm)] text-foreground underline-offset-2 hover:underline"
						aria-disabled={asking}
						onClick={more}
					>
						Show more
					</button>
				</div>
			)}
		</div>
	);
}
