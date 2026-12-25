// A table to look through: filter, order, and every row and column of it. It only
// shows; the file stays as it is.

import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { FileProblem } from '../chrome/file-problem';
import { Opening } from '../chrome/opening';
import { Grid } from './grid';
import type { Column } from './sheet';
import type { Source } from './table-worker';
import { type OpenTable, useTable } from './use-table';
import { keyOf } from './values';

const TYPING_MS = 150;

const count = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`;

const QUIET =
	'rounded-[var(--radius-sm)] text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';

export function TableView({ path, source, line }: { path: string; source: Source; line?: number }) {
	const table = useTable(source, line);
	const { names, why, stopped, sheet, shown, sheetWhy, busy, look } = table;
	const filter = useRef<HTMLInputElement>(null);
	const problem = (said: string) => (
		<FileProblem
			path={path}
			problem={{ kind: /password/i.test(said) ? 'locked' : 'broken', detail: said }}
		/>
	);

	if (stopped && why !== null) {
		return <FileProblem path={path} problem={{ kind: 'other', detail: why }} onRetry={table.again} />;
	}
	if (why !== null) return problem(why);
	const many = names !== null && names.length > 1;
	if (!many && shown === null && sheetWhy === null) return <Opening path={path} />;

	const onKeyDown = (e: KeyboardEvent) => {
		if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
			e.preventDefault();
			e.stopPropagation();
			filter.current?.select();
		}
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: a shortcut for what is inside
		<div className="flex h-full flex-col" onKeyDown={onKeyDown}>
			{many && (
				<div className="flex shrink-0 gap-1 overflow-x-auto border-b border-border bg-muted/20 px-2 py-1.5">
					{names.map((name, i) => (
						<button
							key={name}
							type="button"
							aria-pressed={i === sheet}
							onClick={() => table.pick(i)}
							className={
								i === sheet
									? 'shrink-0 rounded bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground'
									: 'shrink-0 rounded px-2.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground'
							}
						>
							{name}
						</button>
					))}
				</div>
			)}
			{sheetWhy !== null ? (
				<div className="min-h-0 flex-1">{problem(sheetWhy)}</div>
			) : shown === null ? (
				<div className="min-h-0 flex-1">
					<Opening key={sheet} path={path} note={`It has ${names?.length} sheets.`} />
				</div>
			) : shown.info.columns.length === 0 ? (
				<p className="p-4 text-[13px] text-muted-foreground">
					{many ? 'This sheet is empty.' : 'This file is empty.'}
				</p>
			) : (
				<>
					<Filter key={sheet} input={filter} value={look.filter} onChange={(filter) => table.change({ filter })} />
					<Doubt table={table} />
					{shown.info.shown === 0 && shown.look.filter.trim() ? (
						<p className="min-h-0 flex-1 p-4 text-[13px] text-muted-foreground">
							No row has “{shown.look.filter.trim()}”.
						</p>
					) : (
						<Grid key={sheet} table={table} shown={shown} label={many ? names[sheet] : 'Table'} />
					)}
					<div className="flex min-h-9 shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-border bg-[var(--bg-surface)] px-3 py-1.5 text-xs text-muted-foreground">
						<span role="status">
							{shown.look.filter.trim()
								? `${shown.info.shown.toLocaleString()} of ${count(shown.info.total, 'row')}`
								: count(shown.info.total, 'row')}
							{', '}
							{count(shown.info.columns.length, 'column')}
						</span>
						<Working busy={busy} />
						<label className="flex items-center gap-1.5">
							<input
								type="checkbox"
								checked={shown.info.headed}
								onChange={(e) => table.change({ heading: e.target.checked })}
								className="accent-primary"
							/>
							First row is the heading
						</label>
						{shown.look.sort && (
							<button type="button" className={QUIET} onClick={() => table.change({ sort: null })}>
								Back to the file’s order
							</button>
						)}
					</div>
				</>
			)}
		</div>
	);
}

/** Only when it takes long enough to wonder. */
function Working({ busy }: { busy: boolean }) {
	const [say, setSay] = useState(false);
	useEffect(() => {
		if (!busy) return setSay(false);
		const t = setTimeout(() => setSay(true), 400);
		return () => clearTimeout(t);
	}, [busy]);
	return say ? <span>Working…</span> : null;
}

function Filter({
	input,
	value,
	onChange,
}: {
	input: React.RefObject<HTMLInputElement | null>;
	value: string;
	onChange: (value: string) => void;
}) {
	const [typed, setTyped] = useState(value);
	const say = useRef(onChange);
	say.current = onChange;
	useEffect(() => {
		if (typed === value) return;
		const t = setTimeout(() => say.current(typed), TYPING_MS);
		return () => clearTimeout(t);
	}, [typed, value]);
	return (
		<div className="shrink-0 border-b border-border px-3 py-1.5">
			<div className="flex items-center gap-2 rounded-[var(--radius-sm)] border border-border px-2.5 focus-within:border-ring">
				<Search aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
				<input
					ref={input}
					type="text"
					aria-label="Filter rows"
					placeholder="Filter rows"
					value={typed}
					onChange={(e) => setTyped(e.target.value)}
					onKeyDown={(e) => {
						if (e.key !== 'Escape' || typed === '') return;
						e.stopPropagation();
						setTyped('');
					}}
					className="h-7 min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted-foreground"
				/>
				{typed !== '' && (
					<button
						type="button"
						aria-label="Clear the filter"
						className="rounded-[var(--radius-sm)] p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
						onClick={() => {
							setTyped('');
							input.current?.focus();
						}}
					>
						<X aria-hidden className="h-3.5 w-3.5" />
					</button>
				)}
			</div>
		</div>
	);
}

const day = (t: number) =>
	new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });

/** The two ways a cell can be read, this column's first; `null` when there is one. */
export function waysToRead(c: Pick<Column, 'kind' | 'decimal' | 'order'>, cell: string) {
	if (c.kind === 'day') {
		const other = c.order === 'day' ? 'month' : 'day';
		const [a, b] = [keyOf(cell, c), keyOf(cell, { ...c, order: other })];
		if (a === null || b === null) return null;
		return { is: day(a), or: day(b), read: { order: other } as const };
	}
	const other = c.decimal === '.' ? ',' : '.';
	const say = (n: number | null) => (n === null ? null : String(n).replace('.', ' point '));
	const [is, or] = [say(keyOf(cell, c)), say(keyOf(cell, { ...c, decimal: other }))];
	return is === null || or === null ? null : { is, or, read: { decimal: other } as const };
}

/** A sorted column that can be read two ways says which one it took. */
function Doubt({ table }: { table: OpenTable }) {
	const { shown } = table;
	const col = shown?.look.sort?.col;
	const column = col === undefined ? undefined : shown?.info.columns[col];
	if (!shown || col === undefined || !column?.unsure) return null;
	const ways = waysToRead(column, column.unsure);
	if (!ways) return null;
	return (
		<p
			role="status"
			className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1.5 text-xs text-muted-foreground"
		>
			<span>
				“{column.unsure}” could be {ways.is} or {ways.or}. Sorted as {ways.is}.
			</span>
			<button
				type="button"
				className={QUIET}
				onClick={() => table.change({ read: { ...table.look.read, [col]: ways.read } })}
			>
				Sort as {ways.or}
			</button>
		</p>
	);
}
