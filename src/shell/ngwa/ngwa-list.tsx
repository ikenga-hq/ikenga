// The Installed list: one row per thing, what needs attention first, then by
// kind. An item with a problem is in that first group and nowhere else. Which
// rows there are is decided by the address the sidebar writes.
//
// Keys on a row: arrows move, Space turns it on or off, Enter opens its
// folder, the menu key (or right click) opens everything else.

import { ChevronRight } from 'lucide-react';
import { type KeyboardEvent, type MouseEvent, useCallback, useMemo, useRef, useState } from 'react';
import { cn } from '@/components/ui/utils';
import { type EquipRow, filterEquipment, needsAttention } from '@/lib/ngwa/equipment';
import { kindIcon } from '@/lib/ngwa/kind-icon';
import { GROUPS, type GroupId, type InstalledView } from '@/lib/ngwa/location';
import type { NgwaAct, NgwaActionStatus, NgwaItemActionSet } from '@/lib/ngwa/use-ngwa-actions';
import type { NgwaItem } from '@ikenga/contract';
import { NgwaPopMenu, type PopItem } from './ngwa-scope-ops';
import { RowState } from './problem-mark';

export { kindIcon };

/** A row's menu. */
export function rowMenuItems(
	item: NgwaItem,
	a: NgwaItemActionSet,
	openCopy: () => void,
	openPage?: () => void
): PopItem[] {
	const act = (x: NgwaAct, extra: Partial<PopItem> = {}): PopItem => ({
		label: x.label,
		disabledReason: x.disabledReason,
		onSelect: x.run,
		...extra,
	});
	return [
		{ group: true, label: item.display_name || item.name },
		...(openPage ? [{ label: 'Open its page', onSelect: openPage }] : []),
		act(a.toggle, { k: 'Space' }),
		{ sep: true, label: '' },
		act(a.moveToProject),
		act(a.moveToPersonal),
		{
			label: 'Copy to…',
			disabledReason: a.copy.disabledReason,
			keepOpen: true,
			onSelect: openCopy,
		},
		{ sep: true, label: '' },
		act(a.update),
		act(a.remove, { danger: true }),
		{ sep: true, label: '' },
		act(a.openFolder, { k: '↵' }),
		act(a.handToChi),
	];
}

export interface EquipGroup {
	id: 'attention' | GroupId;
	label: string;
	rows: EquipRow[];
}

/** Attention first, then each kind; nobody is listed twice. */
export function groupRows(rows: readonly EquipRow[]): EquipGroup[] {
	const out: EquipGroup[] = [
		{ id: 'attention', label: 'Needs attention', rows: rows.filter(needsAttention) },
		...GROUPS.map((g) => ({
			id: g.id,
			label: g.label,
			rows: rows.filter((r) => r.group === g.id && !needsAttention(r)),
		})),
	];
	return out.filter((g) => g.rows.length > 0);
}

interface RowMenu {
	key: string;
	x: number;
	y: number;
	mode: 'menu' | 'copy';
}

export function NgwaList({
	rows,
	view = 'all',
	group = null,
	scope = null,
	search = '',
	selected,
	onSelect,
	actionsFor,
	onOpenItem,
	status = null,
}: {
	rows: EquipRow[];
	view?: InstalledView;
	group?: GroupId | null;
	scope?: string | null;
	search?: string;
	/** The selected row's key. */
	selected: string | null;
	onSelect: (row: EquipRow) => void;
	actionsFor?: (item: NgwaItem) => NgwaItemActionSet;
	onOpenItem?: (item: NgwaItem) => void;
	status?: NgwaActionStatus | null;
}) {
	const [menu, setMenu] = useState<RowMenu | null>(null);
	const closeMenu = useCallback(() => setMenu(null), []);
	const box = useRef<HTMLDivElement | null>(null);
	const groups = useMemo(
		() => groupRows(filterEquipment(rows, { view, group, scope, search })),
		[rows, view, group, scope, search]
	);
	const flat = groups.flatMap((g) => g.rows);
	const tabStop = flat.some((r) => r.key === selected) ? selected : flat[0]?.key;
	const menuItem = menu ? (rows.find((r) => r.key === menu.key)?.item ?? null) : null;

	function focusRow(key: string | undefined) {
		if (!key) return;
		const row = flat.find((r) => r.key === key);
		if (row) onSelect(row);
		for (const el of box.current?.querySelectorAll<HTMLElement>('[data-row]') ?? []) {
			if (el.dataset.row === key) el.focus();
		}
	}

	function onKeyDown(e: KeyboardEvent, row: EquipRow) {
		const at = flat.findIndex((r) => r.key === row.key);
		const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: flat.length - 1 }[e.key];
		if (to !== undefined) {
			e.preventDefault();
			focusRow(flat[Math.min(Math.max(to, 0), flat.length - 1)]?.key);
			return;
		}
		if ((e.key !== ' ' && e.key !== 'Enter') || !row.item || !actionsFor) return;
		e.preventDefault();
		onSelect(row);
		const a = actionsFor(row.item);
		const act = e.key === ' ' ? a.toggle : a.openFolder;
		if (act.disabledReason === undefined) act.run();
	}

	function onContextMenu(e: MouseEvent<HTMLElement>, row: EquipRow) {
		if (!row.item || !actionsFor) return;
		e.preventDefault();
		onSelect(row);
		// The keyboard's menu key gives no pointer position.
		const r = e.currentTarget.getBoundingClientRect();
		const byKey = e.clientX === 0 && e.clientY === 0;
		setMenu({
			key: row.key,
			x: byKey ? r.left + 48 : e.clientX,
			y: byKey ? r.top + r.height / 2 : e.clientY,
			mode: 'menu',
		});
	}

	return (
		<>
			<div ref={box} data-ngwa-rows="">
				{groups.map((g) => (
					<section key={g.id} aria-label={g.label} data-group={g.id} className="pb-5">
						<h2 className="px-6 pb-2 text-sm font-semibold">{g.label}</h2>
						<ul className="border-t border-border-soft">
							{g.rows.map((row) => (
								<li key={row.key} className="border-b border-border-soft">
									<button
										type="button"
										data-row={row.key}
										data-id={row.item?.id ?? row.issue?.id}
										data-kind={row.kind}
										aria-current={row.key === selected ? 'true' : undefined}
										tabIndex={row.key === tabStop ? 0 : -1}
										onClick={() => onSelect(row)}
										onFocus={() => row.key !== selected && onSelect(row)}
										onDoubleClick={() => row.item && onOpenItem?.(row.item)}
										onKeyDown={(e) => onKeyDown(e, row)}
										onContextMenu={(e) => onContextMenu(e, row)}
										className={cn(
											'flex w-full items-center gap-3.5 px-6 py-2.5 text-left outline-none hover:bg-[var(--bg-raised)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
											row.key === selected && 'bg-[var(--bg-raised)]'
										)}
									>
										<span aria-hidden className="flex-none text-muted-foreground">
											{kindIcon(row.kind as NgwaItem['kind'])}
										</span>
										<span className="flex min-w-0 flex-1 flex-col gap-0.5">
											<span
												className={cn(
													'nm truncate text-sm font-medium',
													row.off && 'text-muted-foreground'
												)}
											>
												{row.label}
											</span>
											{row.detail && (
												<span className="truncate text-[13px] text-muted-foreground">
													{row.detail}
												</span>
											)}
										</span>
										<span className="hidden w-[15%] min-w-28 flex-none truncate text-[13px] text-muted-foreground @min-[38rem]/ngwa:block">
											{row.worksIn}
										</span>
										<span className="flex w-32 flex-none justify-start @max-[30rem]/ngwa:w-auto">
											<RowState row={row} />
										</span>
									</button>
								</li>
							))}
						</ul>
					</section>
				))}
			</div>
			{status && (
				<p
					role="status"
					data-mstatus
					className={cn(
						'sticky bottom-0 border-t border-border bg-[var(--bg-surface)] px-6 py-2 text-[13px]',
						status.tone === 'err' ? 'text-[var(--danger-text)]' : 'text-foreground'
					)}
				>
					{status.text}
				</p>
			)}
			{menu && menuItem && actionsFor && (
				<NgwaPopMenu
					pop={
						menu.mode === 'copy'
							? {
									id: `copy:${menu.key}`,
									title: 'Copy to',
									items: actionsFor(menuItem).copy.targets,
								}
							: {
									id: menu.key,
									title: menuItem.display_name || menuItem.name,
									items: rowMenuItems(
										menuItem,
										actionsFor(menuItem),
										() => setMenu((m) => (m ? { ...m, mode: 'copy' } : m)),
										onOpenItem ? () => onOpenItem(menuItem) : undefined
									),
								}
					}
					onClose={closeMenu}
					className="ctxpop"
					style={{ left: menu.x, top: menu.y }}
				/>
			)}
		</>
	);
}

/** "Open its page", in the detail panel. */
export function OpenPage({ onClick }: { onClick: () => void }) {
	return (
		<button
			type="button"
			onClick={onClick}
			className="inline-flex items-center gap-1 rounded-[var(--radius-xs)] text-[13px] text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
		>
			Open its page
			<ChevronRight aria-hidden className="h-3.5 w-3.5" />
		</button>
	);
}
