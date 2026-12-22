// The files that changed, under who changed them. Arrows move between rows;
// Tab goes in and out. Space ticks, Enter shows.

import { FileText, MoreHorizontal, User } from 'lucide-react';
import { type KeyboardEvent, useRef, useState } from 'react';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/components/ui/utils';
import { StateMark } from '@/shell/notifications/needs-you-row';
import { Tick } from './bits';
import { canTick, filesWord, type Group, lockWords, type Row, shortName, splitPath } from './model';
import type { WhoLooks } from './use-changes';

export interface ListActs {
	tick: (rows: readonly Row[], on: boolean) => void;
	revert: (group: Group) => void;
	openSession: (terminalId: string) => void;
}

const tickOfAll = (rows: readonly Row[]): Row['tick'] =>
	rows.every((r) => r.tick === 'in') ? 'in' : rows.every((r) => r.tick === 'out') ? 'out' : 'part';

export function ChangeList({
	groups,
	who,
	selected,
	onSelect,
	acts,
	disabled,
	label = 'Changed files',
}: {
	groups: readonly Group[];
	who: WhoLooks;
	selected: string | null;
	onSelect: (row: Row) => void;
	/** Absent for someone who can only look. */
	acts: ListActs | null;
	disabled?: boolean;
	label?: string;
}) {
	const box = useRef<HTMLDivElement>(null);
	const rows = groups.flatMap((g) => g.rows);
	const [at, setAt] = useState<string | null>(null);
	// The row Tab lands on: the last one used, else the one shown, else the first.
	const has = (k: string | null) => k !== null && rows.some((r) => r.key === k);
	const current = has(at) ? at : has(selected) ? selected : (rows[0]?.key ?? null);

	const onKeyDown = (e: KeyboardEvent) => {
		const el = (e.target as HTMLElement).closest<HTMLElement>('[data-change-row]');
		if (!el || !box.current) return;
		const all = [...box.current.querySelectorAll<HTMLElement>('[data-change-row]')];
		const i = all.indexOf(el);
		const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: all.length - 1 }[e.key];
		if (to !== undefined) {
			e.preventDefault();
			all[Math.max(0, Math.min(all.length - 1, to))]
				?.querySelector<HTMLElement>('[data-row-main]')
				?.focus();
		} else if (e.key === ' ' && (e.target as HTMLElement).hasAttribute('data-row-main')) {
			// Space on the name ticks it; Enter shows it.
			e.preventDefault();
			el.querySelector<HTMLInputElement>('.ch-tick')?.click();
		}
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: arrows move between the real controls inside
		<div ref={box} onKeyDown={onKeyDown} className="flex flex-col gap-2">
			{groups.map((g) => {
				const name = who.nameOf(g.who);
				const working = who.working(g.who);
				const tickable = g.rows.filter((r) => canTick(r.file));
				return (
					<section key={g.key} aria-label={`${label}, ${name}`} data-change-group={g.key}>
						<div className="flex min-h-[34px] items-center gap-2 px-2 text-[13px]">
							{acts && tickable.length > 0 && (
								<Tick
									aria-label={
										g.key ? `Everything ${name} changed` : 'Everything nobody reported changing'
									}
									state={tickOfAll(tickable)}
									disabled={disabled}
									onTick={(on) => acts.tick(tickable, on)}
								/>
							)}
							{!g.key ? (
								<User
									aria-hidden
									strokeWidth={1.75}
									className="h-3.5 w-3.5 text-muted-foreground"
								/>
							) : (
								<span className="flex w-3.5 justify-center">
									<StateMark kind={who.mark(g.who)} />
								</span>
							)}
							<h3
								className="min-w-0 truncate font-semibold text-foreground"
								title={
									g.key
										? undefined
										: 'No session reported these. You, a command or another program made them.'
								}
							>
								{name}
							</h3>
							<span className="shrink-0 text-xs text-muted-foreground">
								{working ? 'still changing' : filesWord(g.rows.length)}
							</span>
							{acts && (
								<GroupMenu group={g} name={name} who={who} acts={acts} disabled={disabled} />
							)}
						</div>
						<ul>
							{g.rows.map((r) => (
								<RowLine
									key={r.key}
									row={r}
									selected={selected === r.key}
									tabbable={current === r.key}
									disabled={disabled}
									onFocus={() => setAt(r.key)}
									onSelect={() => onSelect(r)}
									onTick={acts ? (on) => acts.tick([r], on) : null}
								/>
							))}
						</ul>
					</section>
				);
			})}
		</div>
	);
}

function RowLine({
	row,
	selected,
	tabbable,
	disabled,
	onFocus,
	onSelect,
	onTick,
}: {
	row: Row;
	selected: boolean;
	tabbable: boolean;
	disabled?: boolean;
	onFocus: () => void;
	onSelect: () => void;
	onTick: ((on: boolean) => void) | null;
}) {
	const [, name] = splitPath(row.file.path);
	const locked = lockWords(row.file);
	return (
		<li
			data-change-row={row.file.path}
			onFocus={onFocus}
			className={cn(
				'flex min-h-[30px] items-center gap-2 rounded-[var(--radius-md)] pr-2 text-[13px] hover:bg-[var(--bg-raised)]',
				onTick ? 'pl-8' : 'pl-6',
				selected && 'bg-[var(--bg-raised)] font-medium'
			)}
		>
			{onTick && (
				<Tick
					aria-label={`Put ${name} in the next commit`}
					state={row.tick}
					tabIndex={tabbable ? 0 : -1}
					disabled={disabled || !canTick(row.file)}
					title={canTick(row.file) ? undefined : (locked ?? undefined)}
					onTick={onTick}
				/>
			)}
			<button
				type="button"
				data-row-main=""
				tabIndex={tabbable ? 0 : -1}
				aria-current={selected || undefined}
				title={row.file.path}
				onClick={onSelect}
				className="flex min-w-0 flex-1 items-center gap-2 self-stretch rounded-[var(--radius-sm)] text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
			>
				<FileText
					aria-hidden
					strokeWidth={1.75}
					className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
				/>
				<span className="min-w-0 flex-1 truncate text-foreground">
					{shortName(name, onTick ? 34 : 26)}
				</span>
				<span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">
					{row.fact}
				</span>
			</button>
		</li>
	);
}

function GroupMenu({
	group,
	name,
	who,
	acts,
	disabled,
}: {
	group: Group;
	name: string;
	who: WhoLooks;
	acts: ListActs;
	disabled?: boolean;
}) {
	const open = group.who.filter((w) => who.live(w.id));
	const tickable = group.rows.filter((r) => canTick(r.file));
	const free = group.rows.filter((r) => !r.file.lock);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				aria-label={`More for ${name}`}
				title={`More for ${name}`}
				className="ml-auto flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-muted-foreground outline-none hover:bg-[var(--bg-raised)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
			>
				<MoreHorizontal aria-hidden className="h-4 w-4" />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="text-[13px]">
				{open.map((w) => (
					<DropdownMenuItem key={w.id} onSelect={() => acts.openSession(w.id)}>
						Open {who.nameOf([w])}
					</DropdownMenuItem>
				))}
				<DropdownMenuItem
					disabled={disabled || tickable.length === 0}
					onSelect={() => acts.tick(tickable, true)}
				>
					Tick all
				</DropdownMenuItem>
				<DropdownMenuItem
					disabled={disabled || tickable.length === 0}
					onSelect={() => acts.tick(tickable, false)}
				>
					Untick all
				</DropdownMenuItem>
				<DropdownMenuSeparator />
				<DropdownMenuItem
					variant="destructive"
					disabled={disabled || free.length === 0}
					onSelect={() => acts.revert(group)}
				>
					Revert all…
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
