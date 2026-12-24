// A workbook as tables, one sheet at a time, read-only.

import { useCallback, useEffect, useRef, useState } from 'react';
import { FileProblem } from '../chrome/file-problem';
import { Opening } from '../chrome/opening';
import { type LoadedFile, WithFile } from '../lib/with-file';
import type { Row } from '../lib/xlsx-read';
import type { FromWorkbook, ToWorkbook } from '../lib/xlsx-worker';

interface XlsxViewProps {
	path: string;
}

/** Rows brought at a time. */
const STEP = 2000;

/** The "showing first N of M rows" note, or null when everything is shown. */
export function rowCapNote(total: number, shown: number): string | null {
	if (shown >= total) return null;
	return `First ${shown.toLocaleString()} of ${total.toLocaleString()} rows`;
}

export function XlsxView({ path }: XlsxViewProps) {
	return <WithFile path={path}>{(file) => <Workbook file={file} />}</WithFile>;
}

function Workbook({ file }: { file: LoadedFile }) {
	const [names, setNames] = useState<string[] | null>(null);
	const [sheet, setSheet] = useState(0);
	const [table, setTable] = useState<{ rows: Row[]; total: number } | null>(null);
	const [why, setWhy] = useState<string | null>(null);
	const worker = useRef<Worker | null>(null);
	const ask = useCallback((m: ToWorkbook) => worker.current?.postMessage(m), []);

	useEffect(() => {
		const w = new Worker(new URL('../lib/xlsx-worker.ts', import.meta.url), { type: 'module' });
		worker.current = w;
		setNames(null);
		setTable(null);
		setWhy(null);
		setSheet(0);
		w.onmessage = (e: MessageEvent<FromWorkbook>) => {
			const m = e.data;
			if ('why' in m) setWhy(m.why);
			else if ('names' in m) {
				setNames(m.names);
				if (m.names.length > 0) ask({ sheet: 0, from: 0, count: STEP });
				else setWhy('no sheets');
			} else {
				setTable((t) => ({ total: m.total, rows: m.from === 0 ? m.rows : [...(t?.rows ?? []), ...m.rows] }));
			}
		};
		w.onerror = (e) => setWhy(e.message || 'the reader stopped');
		ask({ bytes: file.bytes });
		return () => {
			worker.current = null;
			w.terminate();
		};
	}, [file, ask]);

	const pick = (i: number) => {
		if (i === sheet) return;
		setSheet(i);
		setTable(null);
		ask({ sheet: i, from: 0, count: STEP });
	};

	if (why !== null) {
		const kind = /password/i.test(why) ? 'locked' : 'broken';
		return <FileProblem path={file.path} problem={{ kind, detail: why }} />;
	}
	if (names === null || (table === null && names.length < 2)) return <Opening path={file.path} />;
	const rows = table?.rows ?? [];
	const note = table && rowCapNote(table.total, rows.length);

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
						onClick={() => ask({ sheet, from: rows.length, count: STEP })}
					>
						Show more
					</button>
				</div>
			)}
		</div>
	);
}
