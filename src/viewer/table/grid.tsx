// The rows and columns in sight of a table of any length.

// biome-ignore-all lint/a11y/useSemanticElements: rows are placed by hand, which <table> can't
// biome-ignore-all lint/a11y/useFocusableInteractive: the grid has the focus and names its cell

import {
	type KeyboardEvent,
	type PointerEvent,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { cn } from '@/components/ui/utils';
import { copyText } from '@/lib/clipboard';
import { toast } from '@/lib/toast';
import type { Column } from './sheet';
import { BLOCK, type Row } from './table-worker';
import type { OpenTable, Shown } from './use-table';

const ROW = 28;
const HEAD = 32;
/** Taller than this, browsers lose count; a longer table is scrolled in larger steps. */
const TALLEST = 15_000_000;
const OVER = 12;

interface Place {
	row: number;
	col: number;
}

/** Of a digit, the widest of what stands in most columns; a day must not be cut. */
const SIGN = 8;
const widthOf = (c: Column) => Math.round(Math.max(64, Math.min(340, c.width * SIGN + 24)));
/** More than fits in the widest column. */
const DRAWN = 300;
const oneLine = (text: string) => text.slice(0, DRAWN).replace(/\r?\n|\r/g, ' ↵ ');
const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max));

export function Grid({ table, shown, label }: { table: OpenTable; shown: Shown; label: string }) {
	const { info, look, blocks } = shown;
	const { columns } = info;
	const { need, change, copy } = table;
	const id = useId();
	const box = useRef<HTMLDivElement>(null);
	const [scroll, setScroll] = useState({ top: 0, left: 0 });
	const [size, setSize] = useState({ width: 900, height: 600 });
	const [at, setAt] = useState<Place | null>(null);
	const [other, setOther] = useState<Place | null>(null);
	const dragging = useRef(false);

	const numbers = String(info.total + 1).length * 8 + 20;
	const lefts = useMemo(() => {
		const xs = [numbers];
		for (const c of columns) xs.push(xs[xs.length - 1] + widthOf(c));
		return xs;
	}, [columns, numbers]);
	const full = info.shown * ROW;
	const height = Math.min(full, TALLEST);
	const inSight = Math.max(ROW, size.height - HEAD);
	// Where in the whole table the box looks, and the way back.
	const stretch = full > height ? (full - inSight) / (height - inSight) : 1;
	const top = scroll.top * stretch;
	const first = clamp(Math.floor(top / ROW) - OVER, Math.max(0, info.shown - 1));
	const end = Math.min(info.shown, Math.ceil((top + inSight) / ROW) + OVER);

	useLayoutEffect(() => {
		const el = box.current;
		if (!el || typeof ResizeObserver === 'undefined') return;
		const measure = () => setSize({ width: el.clientWidth, height: el.clientHeight });
		measure();
		const seen = new ResizeObserver(measure);
		seen.observe(el);
		return () => seen.disconnect();
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: a block let go is asked for again
	useEffect(() => need(first, end), [need, first, end, blocks]);

	const show = useCallback(
		(p: Place) => {
			const el = box.current;
			if (!el) return;
			const y = p.row * ROW;
			const from = el.scrollTop * stretch;
			if (y < from) el.scrollTop = y / stretch;
			else if (y + ROW > from + inSight) el.scrollTop = Math.ceil((y + ROW - inSight) / stretch);
			const [x, right] = [lefts[p.col], lefts[p.col + 1]];
			if (x - numbers < el.scrollLeft) el.scrollLeft = x - numbers;
			else if (right > el.scrollLeft + size.width) el.scrollLeft = Math.min(x - numbers, right - size.width);
		},
		[stretch, inSight, lefts, numbers, size.width]
	);

	// The whole text of a cell opens under the table and takes room: the cell stays in
	// sight, unless someone has scrolled away from it.
	const follow = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only when the room changes
	useEffect(() => {
		if (follow.current && at) show(other ?? at);
	}, [inSight]);

	// Another order, or other rows: what was marked is somewhere else now.
	const view = shown.view;
	const goTo = info.goTo;
	const seen = useRef(-1);
	useEffect(() => {
		if (seen.current === view) return;
		const opened = seen.current === -1;
		seen.current = view;
		setOther(null);
		if (goTo !== null) {
			setAt({ row: goTo, col: 0 });
			show({ row: goTo, col: 0 });
			return;
		}
		setAt(null);
		if (!opened && box.current) box.current.scrollTop = 0;
	}, [view, goTo, show]);

	const rowAt = (r: number): Row | undefined => blocks.get(Math.floor(r / BLOCK))?.[r % BLOCK];
	const last: Place = { row: info.shown - 1, col: columns.length - 1 };
	const area = at && {
		from: Math.min(at.row, other?.row ?? at.row),
		to: Math.max(at.row, other?.row ?? at.row),
		left: Math.min(at.col, other?.col ?? at.col),
		right: Math.max(at.col, other?.col ?? at.col),
	};
	const marked = (r: number, c: number) =>
		area !== null && r >= area.from && r <= area.to && c >= area.left && c <= area.right;

	const copyMarked = async () => {
		if (!area) return;
		const cells = (area.to - area.from + 1) * (area.right - area.left + 1);
		const text = await copy(area);
		if (text === null) {
			toast({ label: 'The table has changed. Nothing was copied.', variant: 'notice' });
			return;
		}
		await copyText(text, {
			successLabel: cells === 1 ? 'Cell copied' : `${cells.toLocaleString()} cells copied`,
		});
	};

	const onKeyDown = (e: KeyboardEvent) => {
		if (e.target !== box.current || last.row < 0 || last.col < 0) return;
		const mod = e.ctrlKey || e.metaKey;
		if (mod && e.key.toLowerCase() === 'c') {
			// Words marked in the page are the browser's to copy.
			if (!area || String(getSelection()) !== '') return;
			e.preventDefault();
			void copyMarked();
			return;
		}
		if (mod && e.key.toLowerCase() === 'a') {
			e.preventDefault();
			setAt({ row: 0, col: 0 });
			setOther(last);
			return;
		}
		if (e.key === 'Escape' && at) {
			e.stopPropagation();
			setAt(null);
			setOther(null);
			return;
		}
		if (e.altKey) return;
		const page = Math.max(1, Math.floor(inSight / ROW) - 1);
		const p = (e.shiftKey && other) || at || { row: Math.ceil(top / ROW), col: 0 };
		const to: Record<string, Place> = {
			ArrowDown: { row: mod ? last.row : at ? p.row + 1 : p.row, col: p.col },
			ArrowUp: { row: mod ? 0 : p.row - 1, col: p.col },
			ArrowRight: { row: p.row, col: mod ? last.col : at ? p.col + 1 : p.col },
			ArrowLeft: { row: p.row, col: mod ? 0 : p.col - 1 },
			PageDown: { row: p.row + page, col: p.col },
			PageUp: { row: p.row - page, col: p.col },
			Home: { row: mod ? 0 : p.row, col: 0 },
			End: { row: mod ? last.row : p.row, col: last.col },
		};
		const next = to[e.key];
		if (!next) return;
		e.preventDefault();
		const place = { row: clamp(next.row, last.row), col: clamp(next.col, last.col) };
		if (e.shiftKey && at) setOther(place);
		else {
			setAt(place);
			setOther(null);
		}
		follow.current = true;
		show(place);
	};

	const onPointerDown = (e: PointerEvent, p: Place) => {
		if (e.button !== 0) return;
		if (e.shiftKey && at) setOther(p);
		else {
			setAt(p);
			setOther(null);
		}
		follow.current = true;
		dragging.current = e.pointerType === 'mouse';
	};
	useEffect(() => {
		const stop = () => {
			dragging.current = false;
		};
		addEventListener('pointerup', stop);
		return () => removeEventListener('pointerup', stop);
	}, []);

	const cols: number[] = [];
	for (let c = 0; c < columns.length; c++) {
		if (lefts[c + 1] > scroll.left && lefts[c] < scroll.left + size.width + 200) cols.push(c);
	}
	const sort = look.sort;
	const cellId = (p: Place) => `${id}-${p.row}-${p.col}`;
	const atDrawn = at && at.row >= first && at.row < end && cols.includes(at.col);
	const text = at ? rowAt(at.row)?.cells[at.col] : undefined;
	const cut = at && text && (/[\r\n]/.test(text) || text.length * SIGN + 20 > widthOf(columns[at.col]));

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div
				ref={box}
				role="grid"
				aria-label={label}
				aria-busy={table.busy}
				aria-rowcount={info.shown + 1}
				aria-colcount={columns.length + 1}
				aria-multiselectable
				aria-activedescendant={atDrawn ? cellId(at) : undefined}
				tabIndex={0}
				onKeyDown={onKeyDown}
				onWheel={() => {
					follow.current = false;
				}}
				onScroll={(e) => setScroll({ top: e.currentTarget.scrollTop, left: e.currentTarget.scrollLeft })}
				className="group min-h-0 flex-1 select-none overflow-auto text-[13px] tabular-nums outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
			>
				<div className="relative" style={{ height: height + HEAD, width: lefts[columns.length] }}>
					<div
						role="row"
						aria-rowindex={1}
						className="sticky top-0 z-20 border-b border-border bg-[var(--bg-surface)] text-xs text-muted-foreground"
						style={{ height: HEAD }}
					>
						{cols.map((c) => {
							const sorted = sort?.col === c;
							const right = columns[c].kind === 'number';
							const Arrow = sort?.down ? ArrowDown : ArrowUp;
							return (
								<div
									key={c}
									role="columnheader"
									aria-colindex={c + 2}
									aria-sort={sorted ? (sort.down ? 'descending' : 'ascending') : 'none'}
									className="absolute inset-y-0"
									style={{ left: lefts[c], width: widthOf(columns[c]) }}
								>
									<button
										type="button"
										title={columns[c].name.slice(0, DRAWN) || undefined}
										onClick={() =>
											change({
												sort: !sorted
													? { col: c, down: false }
													: sort.down
														? null
														: { col: c, down: true },
											})
										}
										className={cn(
											'flex h-full w-full items-center gap-1 px-2.5 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring',
											right && 'justify-end',
											sorted && 'text-foreground'
										)}
									>
										<span className="truncate">
											{oneLine(columns[c].name) || <span className="sr-only">Column {c + 1}</span>}
										</span>
										{sorted && <Arrow aria-hidden className="h-3 w-3 shrink-0" />}
									</button>
								</div>
							);
						})}
						<div
							role="columnheader"
							aria-colindex={1}
							className="sticky left-0 z-10 h-full bg-[var(--bg-surface)]"
							style={{ width: numbers }}
						>
							<span className="sr-only">Row</span>
						</div>
					</div>
					{Array.from({ length: Math.max(0, end - first) }, (_, i) => {
						const r = first + i;
						const row = rowAt(r);
						return (
							<div
								key={r}
								role="row"
								aria-rowindex={r + 2}
								className="absolute left-0 w-full border-b border-border/60 hover:bg-[var(--bg-raised)]/50"
								style={{ height: ROW, top: HEAD + scroll.top + (r * ROW - top) }}
							>
								{cols.map((c) => (
									<div
										key={c}
										id={cellId({ row: r, col: c })}
										role="gridcell"
										aria-colindex={c + 2}
										aria-selected={marked(r, c)}
										onPointerDown={(e) => onPointerDown(e, { row: r, col: c })}
										onPointerEnter={() => dragging.current && setOther({ row: r, col: c })}
										className={cn(
											'absolute inset-y-0 truncate whitespace-pre px-2.5 leading-7',
											columns[c].kind === 'number' && 'text-right',
											marked(r, c) && 'bg-primary/15',
											at?.row === r && at.col === c && 'ring-1 ring-inset ring-primary/70'
										)}
										style={{ left: lefts[c], width: widthOf(columns[c]) }}
									>
										{oneLine(row?.cells[c] ?? '')}
									</div>
								))}
								<div
									role="rowheader"
									aria-colindex={1}
									className="sticky left-0 z-10 h-full bg-[var(--bg-base)] px-2.5 text-right text-xs leading-7 text-muted-foreground"
									style={{ width: numbers }}
								>
									{row ? row.at + 1 : ''}
								</div>
							</div>
						);
					})}
				</div>
			</div>
			{cut && (
				<div
					data-state="whole-cell"
					className="max-h-32 shrink-0 select-text overflow-auto whitespace-pre-wrap break-words border-t border-border bg-[var(--bg-surface)] px-3 py-2 text-[13px]"
				>
					{text}
				</div>
			)}
		</div>
	);
}
