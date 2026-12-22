// Ngwa's sidebar: where to look (Installed, Needs attention, Updates, Store),
// filters for the list on screen, and the two whole-machine pages at the foot.
// On an item's page it lists that item's sections instead.
//
// It keeps no state: the focused pane's address says what is selected, and a
// click changes that address (`lib/ngwa/location`). Counts are the lengths of
// the very lists they open; while those are being read there is no number.

import { ChevronLeft, Search } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { cn } from '@/components/ui/utils';
import { type EquipRow, filterEquipment } from '@/lib/ngwa/equipment';
import {
	GROUPS,
	itemPath,
	type NgwaLocation,
	ngwaPath,
	type StoreFrom,
	type StoreTrust,
} from '@/lib/ngwa/location';
import { useChecks, useEquipment } from '@/lib/ngwa/use-equipment';
import {
	catalogFacets,
	passesStoreFilter,
	registryFacets,
	type StoreFilter,
	useStoreRows,
} from '@/lib/ngwa/use-store-rows';
import { useShellStore } from '@/lib/shell/shell-store';
import { itemSections, sectionFromTab } from './item-sections';
import { goNgwa, useNgwaLocation } from './ngwa-nav';
import { usePkgWorkflowGraphs } from './use-pkg-workflow-graphs';

const FROM: ReadonlyArray<{ id: StoreFrom; label: string }> = [
	{ id: 'registry', label: 'Ikenga registry' },
	{ id: 'git', label: 'A git repository' },
	{ id: 'npx', label: 'npx' },
];
const TRUST: ReadonlyArray<{ id: StoreTrust; label: string }> = [
	{ id: 'signed', label: 'Signed' },
	{ id: 'unsigned', label: 'Unsigned' },
];
const TYPING_MS = 150;

const HERE: NgwaLocation = {
	place: 'installed',
	itemId: null,
	tab: null,
	view: 'all',
	group: null,
	scope: null,
	from: null,
	trust: null,
	search: '',
};

/** The item an address names, with its row. */
export function findRow(rows: readonly EquipRow[], itemId: string | null) {
	if (!itemId) return null;
	const has = (r: EquipRow) => r.copies.some((c) => c.id === itemId);
	return rows.find(has) ?? rows.find((r) => r.copies.some((c) => c.name === itemId)) ?? null;
}

function Entry({
	label,
	count,
	loud,
	on,
	onClick,
}: {
	label: string;
	/** Undefined: nothing to count, or not known yet. */
	count?: number;
	/** The count is about something wrong or waiting. */
	loud?: boolean;
	on: boolean;
	onClick: () => void;
}) {
	return (
		<li>
			<button
				type="button"
				aria-current={on ? 'true' : undefined}
				onClick={onClick}
				className={cn(
					'flex h-[30px] w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2 text-left text-[13px] outline-none hover:bg-[var(--bg-raised)] focus-visible:ring-2 focus-visible:ring-ring',
					on && 'bg-[var(--bg-raised)] font-medium'
				)}
			>
				<span className="min-w-0 truncate">{label}</span>
				{count !== undefined && (
					<span
						className={cn(
							'flex-none text-xs tabular-nums',
							loud && count > 0 ? 'text-[var(--achievement-text)]' : 'text-muted-foreground'
						)}
					>
						{count}
					</span>
				)}
			</button>
		</li>
	);
}

function Part({ title, children }: { title?: string; children: ReactNode }) {
	return (
		<section
			aria-label={title}
			className="border-t border-border-soft py-2.5 first:border-t-0 first:pt-1"
		>
			{title && <h2 className="px-2 pb-1 pt-0.5 text-[13px] font-semibold">{title}</h2>}
			<ul className="flex flex-col">{children}</ul>
		</section>
	);
}

/** Finds in the list on screen. The address follows a moment after typing. */
function Find({ at, label, onGo }: { at: string; label: string; onGo: (text: string) => void }) {
	const [text, setText] = useState(at);
	// Someone else changed the address: a link, Back, the other list.
	useEffect(() => setText(at), [at]);
	useEffect(() => {
		if (text === at) return;
		const t = setTimeout(() => onGo(text), TYPING_MS);
		return () => clearTimeout(t);
	}, [text, at, onGo]);
	return (
		<label className="flex h-[34px] flex-none items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--edge)] bg-[var(--bg-base)] px-2.5 focus-within:ring-2 focus-within:ring-ring">
			<Search aria-hidden className="h-3.5 w-3.5 flex-none text-muted-foreground" />
			<input
				type="search"
				aria-label={label}
				placeholder={label}
				value={text}
				onChange={(e) => setText(e.target.value)}
				onKeyDown={(e) => {
					if (e.key !== 'ArrowDown' && e.key !== 'Enter') return;
					const first = document.querySelector<HTMLElement>('[data-ngwa-rows] [data-row]');
					if (!first) return;
					e.preventDefault();
					first.focus();
				}}
				className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted-foreground"
			/>
		</label>
	);
}

/** An item's page: its sections, and the way back. */
function ItemNav({ loc, row, go }: { loc: NgwaLocation; row: EquipRow; go: (p: string) => void }) {
	const item =
		row.copies.find((c) => c.id === loc.itemId) ?? (row.item as NonNullable<EquipRow['item']>);
	const { graphs } = usePkgWorkflowGraphs(item.owner_pkg_id ?? item.id, item.install_path);
	const sections = itemSections(item, row, graphs.length);
	const current = sectionFromTab(loc.tab, sections);
	return (
		<>
			<button
				type="button"
				onClick={() => go(ngwaPath('installed'))}
				className="mb-1 flex h-[30px] w-full flex-none items-center gap-2 rounded-[var(--radius-sm)] px-1 text-left text-[13px] outline-none hover:bg-[var(--bg-raised)] focus-visible:ring-2 focus-visible:ring-ring"
			>
				<ChevronLeft aria-hidden className="h-4 w-4 text-muted-foreground" />
				Installed
			</button>
			<ul aria-label={row.label} className="flex flex-col">
				{sections.map((s) => (
					<Entry
						key={s.id}
						label={s.label}
						count={s.count}
						on={s.id === current}
						onClick={() => go(itemPath(item.id, s.id))}
					/>
				))}
			</ul>
		</>
	);
}

export function NgwaSidebar({ onWent }: { onWent?: () => void } = {}) {
	const found = useNgwaLocation();
	const loc = found ?? HERE;
	const eq = useEquipment();
	const checks = useChecks();
	const inStore = loc.place === 'store';
	const store = useStoreRows(eq.storeCatalog, inStore);
	const projects = useShellStore((s) => s.projects);
	const activeId = useShellStore((s) => s.activeProjectId);

	const go = useMemo(
		() => (path: string) => {
			goNgwa(path);
			onWent?.();
		},
		[onWent]
	);
	const n = (count: number) => (eq.known ? count : undefined);
	const itemRow = loc.place === 'item' ? findRow(eq.rows, loc.itemId) : null;

	// What stays when one filter changes: the rest of them.
	const filtered = (change: Record<string, string | null>) =>
		inStore
			? ngwaPath('store', {
					kind: loc.group,
					from: loc.from,
					trust: loc.trust,
					search: loc.search,
					...change,
				})
			: ngwaPath('installed', {
					view: loc.view === 'all' ? null : loc.view,
					kind: loc.group,
					scope: loc.scope,
					search: loc.search,
					...change,
				});
	const setSearch = useMemo(() => {
		const base = { ...loc };
		return (search: string) =>
			goNgwa(
				base.place === 'store'
					? ngwaPath('store', { kind: base.group, from: base.from, trust: base.trust, search })
					: ngwaPath('installed', {
							view: base.view === 'all' ? null : base.view,
							kind: base.group,
							scope: base.scope,
							search,
						})
			);
	}, [loc]);

	const storeFacets = useMemo(
		() => [...store.registry.map(registryFacets), ...store.primitives.map(catalogFacets)],
		[store.registry, store.primitives]
	);
	const storeCount = (f: StoreFilter) =>
		storeFacets.length ? storeFacets.filter((x) => passesStoreFilter(x, f)).length : undefined;
	const toggled = (now: string | null, id: string) => (now === id ? null : id);

	const onList = loc.place === 'installed' && found !== null;
	const scopes = useMemo(() => {
		const ids = new Set(eq.rows.flatMap((r) => r.scopes));
		ids.delete('personal');
		const known = projects.filter((p) => ids.has(p.id));
		known.sort((a, b) => Number(b.id === activeId) - Number(a.id === activeId));
		return known.map((p) => ({ id: p.id, label: `Only ${p.display_name || p.id}` }));
	}, [eq.rows, projects, activeId]);

	if (itemRow?.item) {
		return (
			<div className="flex h-full min-h-0 flex-col overflow-y-auto p-2" data-ngwa-sidebar="item">
				<ItemNav loc={loc} row={itemRow} go={go} />
			</div>
		);
	}

	return (
		<div className="flex h-full min-h-0 flex-col" data-ngwa-sidebar={loc.place}>
			<div className="flex-none px-3 pb-1.5 pt-3">
				<Find
					at={onList || inStore ? loc.search : ''}
					label={inStore ? 'Find in Store' : 'Find equipment'}
					onGo={setSearch}
				/>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
				<Part>
					<Entry
						label="Installed"
						count={n(eq.rows.length)}
						on={onList && loc.view === 'all'}
						onClick={() => go(ngwaPath('installed'))}
					/>
					<Entry
						label="Needs attention"
						count={n(eq.counts.attention)}
						loud
						on={onList && loc.view === 'attention'}
						onClick={() => go(ngwaPath('installed', { view: 'attention' }))}
					/>
					<Entry
						label="Updates"
						count={eq.registryKnown ? n(eq.counts.updates) : undefined}
						on={onList && loc.view === 'updates'}
						onClick={() => go(ngwaPath('installed', { view: 'updates' }))}
					/>
					<Entry label="Store" on={inStore} onClick={() => go(ngwaPath('store'))} />
				</Part>

				<Part title="Kind">
					{GROUPS.map((g) => (
						<Entry
							key={g.id}
							label={g.label}
							count={
								inStore
									? storeCount({ group: g.id })
									: n(filterEquipment(eq.rows, { group: g.id }).length)
							}
							on={(onList || inStore) && loc.group === g.id}
							onClick={() => go(filtered({ kind: toggled(loc.group, g.id) }))}
						/>
					))}
				</Part>

				{inStore ? (
					<>
						<Part title="Comes from">
							{FROM.map((f) => (
								<Entry
									key={f.id}
									label={f.label}
									count={storeCount({ from: f.id })}
									on={loc.from === f.id}
									onClick={() => go(filtered({ from: toggled(loc.from, f.id) }))}
								/>
							))}
						</Part>
						<Part title="Trust">
							{TRUST.map((t) => (
								<Entry
									key={t.id}
									label={t.label}
									count={storeCount({ trust: t.id })}
									on={loc.trust === t.id}
									onClick={() => go(filtered({ trust: toggled(loc.trust, t.id) }))}
								/>
							))}
						</Part>
					</>
				) : (
					<Part title="Works in">
						<Entry
							label="Every project"
							count={n(filterEquipment(eq.rows, { scope: 'personal' }).length)}
							on={onList && loc.scope === 'personal'}
							onClick={() => go(filtered({ scope: toggled(loc.scope, 'personal') }))}
						/>
						{scopes.map((s) => (
							<Entry
								key={s.id}
								label={s.label}
								count={n(filterEquipment(eq.rows, { scope: s.id }).length)}
								on={onList && loc.scope === s.id}
								onClick={() => go(filtered({ scope: toggled(loc.scope, s.id) }))}
							/>
						))}
					</Part>
				)}
			</div>
			<ul className="flex-none border-t border-border-soft p-2">
				<Entry
					label="Compare across projects"
					on={loc.place === 'scopes'}
					onClick={() => go(ngwaPath('scopes'))}
				/>
				<Entry
					label="System check"
					count={checks.count}
					loud
					on={loc.place === 'health'}
					onClick={() => go(ngwaPath('health'))}
				/>
			</ul>
		</div>
	);
}
