// You, your agents and your packages against the services. One stop for Tab:
// arrow keys move between the squares, Enter opens one. On a narrow page the
// same answers are a list by service.

import { type KeyboardEvent, useRef, useState } from 'react';

import { cn } from '@/components/ui/utils';
import { CARD } from '@/shell/home/section';
import { D05_FOCUS } from '@/shell/people/focus';
import { State } from '@/shell/settings/section';
import { CAN_WORDS, type Can } from './access-model';

export interface GridRow {
	id: string;
	name: string;
	/** What it is, under its name. */
	sub: string;
	/** It belongs to the row above it that isn't one of these. */
	under?: boolean;
}

interface Props<R extends GridRow, S extends { id: string; name: string }> {
	rows: readonly R[];
	services: readonly S[];
	can: (row: R, service: S) => Can;
	/** Instead of the usual word for `none`. */
	none?: string;
	/** `from`: the square, which gets the focus back. */
	onOpen: (row: R, service: S, from: HTMLElement) => void;
}

const TONE: Readonly<Record<Can, 'live' | 'needs' | 'quiet'>> = {
	can: 'live',
	missing: 'needs',
	held: 'needs',
	unsure: 'quiet',
	none: 'quiet',
};

const RowName = ({ row }: { row: GridRow }) => (
	<span className={cn('block', row.under && 'pl-3')}>
		<span className="block font-medium text-foreground [overflow-wrap:anywhere]">{row.name}</span>
		<span className="block text-xs font-normal text-muted-foreground">{row.sub}</span>
	</span>
);

function Answer({ value, none }: { value: Can; none: string }) {
	if (value === 'none') return <span className="text-xs text-muted-foreground">{none}</span>;
	return <State tone={TONE[value]}>{CAN_WORDS[value]}</State>;
}

const SQUARE =
	'flex min-h-9 w-full items-center rounded-[var(--radius-sm)] px-2 text-left outline-none hover:bg-[var(--bg-raised)]';

export function AccessGrid<R extends GridRow, S extends { id: string; name: string }>(
	props: Props<R, S>
) {
	return (
		<div className={cn('@container', D05_FOCUS)}>
			<Grid {...props} />
			<ByService {...props} />
		</div>
	);
}

function Grid<R extends GridRow, S extends { id: string; name: string }>({
	rows,
	services,
	can,
	none = CAN_WORDS.none,
	onOpen,
}: Props<R, S>) {
	const [at, setAt] = useState({ row: 0, col: 0 });
	const table = useRef<HTMLTableElement>(null);
	// A row or a service may have gone since.
	const here = {
		row: Math.min(at.row, rows.length - 1),
		col: Math.min(at.col, services.length - 1),
	};

	const move = (e: KeyboardEvent) => {
		if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
		const to = { ...here };
		if (e.key === 'ArrowRight') to.col++;
		else if (e.key === 'ArrowLeft') to.col--;
		else if (e.key === 'ArrowDown') to.row++;
		else if (e.key === 'ArrowUp') to.row--;
		else if (e.key === 'Home') to.col = 0;
		else if (e.key === 'End') to.col = services.length - 1;
		else return;
		e.preventDefault();
		to.row = Math.max(0, Math.min(to.row, rows.length - 1));
		to.col = Math.max(0, Math.min(to.col, services.length - 1));
		setAt(to);
		table.current?.querySelector<HTMLElement>(`[data-at="${to.row}:${to.col}"]`)?.focus();
	};

	return (
		<div className={cn(CARD, 'hidden overflow-x-auto @2xl:block')}>
			<table
				ref={table}
				// biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: worked with the arrow keys, so it is a grid
				role="grid"
				aria-label="Who can use what"
				className="w-full border-collapse text-left text-[13px]"
				onKeyDown={move}
			>
				<thead>
					<tr>
						<th scope="col" className="px-4 py-2.5 text-xs font-medium text-muted-foreground">
							Who
						</th>
						{services.map((s) => (
							<th
								key={s.id}
								scope="col"
								className="whitespace-nowrap px-3 py-2.5 text-xs font-medium text-muted-foreground last:pr-4"
							>
								{s.name}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{rows.map((row, r) => (
						<tr key={row.id} className="border-t border-border-soft" data-row={row.id}>
							<th
								scope="row"
								className="sticky left-0 min-w-36 bg-[var(--bg-surface)] px-4 py-2 text-left"
							>
								<RowName row={row} />
							</th>
							{services.map((service, c) => {
								const value = can(row, service);
								return (
									<td key={service.id} className="whitespace-nowrap px-1 py-1 last:pr-2">
										<button
											type="button"
											data-at={`${r}:${c}`}
											data-can={value}
											tabIndex={here.row === r && here.col === c ? 0 : -1}
											onFocus={() => setAt({ row: r, col: c })}
											onClick={(e) => onOpen(row, service, e.currentTarget)}
											aria-label={`${row.name}, ${service.name}: ${value === 'none' ? none : CAN_WORDS[value]}`}
											className={SQUARE}
										>
											<Answer value={value} none={none} />
										</button>
									</td>
								);
							})}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

function ByService<R extends GridRow, S extends { id: string; name: string }>({
	rows,
	services,
	can,
	none = CAN_WORDS.none,
	onOpen,
}: Props<R, S>) {
	return (
		<div data-testid="access-by-service" className="flex flex-col gap-3 @2xl:hidden">
			{services.map((service) => {
				const yes = rows.filter((row) => can(row, service) !== 'none');
				return (
					<section key={service.id} aria-label={service.name} className={CARD}>
						<h3 className="m-0 px-4 pt-3 pb-1 text-[13px] font-semibold text-foreground">
							{service.name}
						</h3>
						<ul className="m-0 list-none divide-y divide-border-soft p-0">
							{yes.map((row) => {
								const value = can(row, service);
								return (
									<li key={row.id}>
										<button
											type="button"
											onClick={(e) => onOpen(row, service, e.currentTarget)}
											className="flex min-h-11 w-full items-center justify-between gap-3 px-4 py-2 text-left text-[13px] outline-none hover:bg-[var(--bg-raised)]"
										>
											<span className="min-w-0">
												<RowName row={row} />
											</span>
											<span className="shrink-0">
												<Answer value={value} none={none} />
											</span>
										</button>
									</li>
								);
							})}
						</ul>
						{yes.length === 0 && (
							<p className="m-0 px-4 pb-3 text-xs text-muted-foreground">Nobody can use it.</p>
						)}
					</section>
				);
			})}
		</div>
	);
}
