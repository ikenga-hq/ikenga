// Compare: every thing against every place, or against every engine.
//
// A cell says in words what a session there gets. Choosing one opens what can
// be done about it; every action checks the exact path it would touch, and
// one that can't run says why. What deletes or overwrites asks first.

import { useCallback, useMemo, useRef, useState } from 'react';
import type { NgwaItem } from '@ikenga/contract';
import { cn } from '@/components/ui/utils';
import { groupOf, GROUPS, type GroupId, kindWord } from '@/lib/ngwa/location';
import type { EngineId } from '@/lib/tauri-cmd';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { serverLimits } from '@/lib/ngwa/server-limits';
import { NgwaServerLimits } from './ngwa-server-limits';
import { kindIcon } from '@/lib/ngwa/kind-icon';
import { NgwaPage, Note, Segmented, Waiting } from './ngwa-page';
import {
	ENGINE_IDS,
	NgwaConfirmDialog,
	engineMark,
	errText,
	installedEngines,
	scopeKeyOf,
	scopeMark,
	wireOf,
	type CellMark,
	type ConfirmRequest,
	type MatrixRow,
	type NgwaScopeActions,
	type ScopeColumn,
	type ScopeConflict,
} from './ngwa-scope-model';
import {
	BUILTIN_REMOVE_REASON,
	BUSY_REASON,
	PKG_ONE_SCOPE,
	engineName,
	sourceWord,
	NgwaPopMenu,
	useScopeOps,
	type OpenPop,
	type PopItem,
} from './ngwa-scope-ops';
import './ngwa.css';

export * from './ngwa-scope-model';

// ─── Surface ─────────────────────────────────────────────────────────────────


export interface NgwaScopesSurfaceProps {
	items: NgwaItem[];
	isLoading?: boolean;
	error?: Error | null;
	unreadableSources?: Array<{ source: string; error: string | null; unavailable?: boolean }>;
	scopes: ScopeColumn[];
	/** The user's home directory — the personal scope root. `null` while it is
	 *  unresolved; every path-checked action is then disabled with a reason. */
	homeDir?: string | null;
	actions: NgwaScopeActions;
	/** Against projects, or against engines. */
	by?: 'projects' | 'engines';
	onBy?: (by: 'projects' | 'engines') => void;
	/** Only rows that aren't the same everywhere. */
	onlyDifferent?: boolean;
	onOnlyDifferent?: (only: boolean) => void;
	/** One kind only, from a link that names it. */
	group?: GroupId | null;
	/** Drop `group` and `search`. */
	onShowAll?: () => void;
	onRetry?: () => void;
	/** Open a thing's own page. */
	onOpenItem?: (item: NgwaItem) => void;
	search?: string;
	focusScope?: string;
	/** The snapshot is refetching: open menus would act on stale rows. */
	refreshing?: boolean;
}

/** What is open. Items are rebuilt from the current rows on every render, so a
 *  refetch or a finished mutation can never leave a stale action clickable. */
interface OpenCell {
	id: string;
	rowKey: string;
	col: string;
	engine: boolean;
}

interface EnableTarget {
	label: string;
	go: () => Promise<unknown>;
}

export function NgwaScopesSurface({
	items,
	isLoading = false,
	error = null,
	unreadableSources = [],
	scopes,
	homeDir = null,
	actions,
	by = 'projects',
	onBy,
	onlyDifferent = false,
	onOnlyDifferent,
	group = null,
	onShowAll,
	onRetry,
	onOpenItem,
	search,
	focusScope,
	refreshing = false,
}: NgwaScopesSurfaceProps) {
	const [openCell, setOpenCell] = useState<OpenCell | null>(null);
	const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
	const [status, setStatus] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
	const [pending, setPending] = useState(false);

	const engines = useMemo(() => installedEngines(items), [items]);
	const engineCols = ENGINE_IDS.filter((e) => engines.has(e));
	const hiddenEngines = ENGINE_IDS.filter((e) => !engines.has(e));

	const orderedScopes = useMemo(() => {
		const personal = scopes.filter((s) => s.key === 'personal');
		const projects = scopes.filter((s) => s.key !== 'personal');
		const rank = (s: ScopeColumn) => (s.key === focusScope ? 0 : s.active ? 1 : 2);
		projects.sort((a, b) => rank(a) - rank(b));
		return [...personal, ...projects];
	}, [scopes, focusScope]);
	const ops = useScopeOps({ items, scopes, homeDir, unreadableSources, actions });
	const {
		allRows,
		conflicts,
		unknownReason,
		notScanned,
		scopeLabel,
		rootWhy,
		enableBlock,
		moveSource,
		moveCopyBlock,
		claudeTarget,
		disableBlock,
		engineDisableTarget,
		engineEnableBlock,
		copyRequest,
		moveRequest,
		removeRequest,
		updatePersonalRequest,
		pkgUninstallRequest,
	} = ops;
	const unknown = unknownReason !== undefined;
	// A source the server does not run (the headless daemon: trust, usage, pkg
	// runtime, engine-asset placements) is named apart from one that failed.
	const unreadable = unreadableSources.filter((s) => !s.unavailable);
	const limits = serverLimits(unreadableSources);

	const searchedRows = useMemo(() => {
		const q = search?.trim().toLowerCase();
		if (!q) return allRows;
		return allRows.filter(
			(r) => r.name.toLowerCase().includes(q) || r.label.toLowerCase().includes(q)
		);
	}, [allRows, search]);
	/** Everything this comparison can say something about. */
	const comparable = useMemo(
		() =>
			searchedRows.filter((r) => {
				if (group && groupOf(r.kind) !== group) return false;
				// Engines and services work everywhere; a package sets itself up
				// for your engines.
				if (by === 'projects') return groupOf(r.kind) !== 'engines';
				return !r.pkg && r.storeKind !== null;
			}),
		[searchedRows, group, by]
	);
	const cellsOf = (row: MatrixRow): CellWords[] =>
		by === 'projects'
			? orderedScopes
					.filter((c) => c.key !== 'personal')
					.map((c) => scopeWords(row, c, conflicts.get(row.key) ?? null, cellUnknown(c)))
			: engineCols.map((e) => engineWords(row, e, unknown));
	function cellUnknown(col: ScopeColumn): boolean {
		return unknown || notScanned(col.key) !== undefined;
	}
	const isDifferent = (row: MatrixRow) => {
		const known = cellsOf(row).filter((c) => c.text !== UNKNOWN);
		const own = known.filter((c) => c.own);
		return by === 'projects' ? own.length > 0 : new Set(known.map((c) => c.text)).size > 1;
	};
	const different = comparable.filter(isDifferent);
	const rows = onlyDifferent ? different : comparable;

	const unregistered = useMemo(() => {
		const visible = new Set(orderedScopes.map((s) => s.key));
		const keys = new Set<string>();
		for (const it of items) {
			const k = scopeKeyOf(it.scope);
			if (!visible.has(k)) keys.add(k);
		}
		return [...keys];
	}, [items, orderedScopes]);

	const run = useCallback(async (label: string, fn: () => Promise<unknown>) => {
		setPending(true);
		setStatus(null);
		try {
			await fn();
			setStatus({ tone: 'ok', text: label });
		} catch (e) {
			setStatus({ tone: 'err', text: `Not done: ${label}. ${errText(e)}` });
		} finally {
			setPending(false);
		}
	}, []);

	const closePop = useCallback(() => setOpenCell(null), []);
	const busy = pending || refreshing;

	// ── Popover content ──
	function scopePopItems(row: MatrixRow, col: ScopeColumn): PopItem[] {
		const here = row.byScope.get(col.key);
		const scope = wireOf(col.key);
		const where = col.label;
		const on_ = `Turn on in ${where}`;
		const off_ = `Turn off in ${where}`;
		const move_ = `Move it to ${where}…`;
		const copy_ = col.key === 'personal' ? 'Copy it here…' : `Give ${where} its own copy…`;

		if (row.kind === 'schedule' || row.kind === 'workflow') {
			const why =
				row.kind === 'schedule'
					? `It comes with ${row.items[0]?.owner_pkg_id ?? 'a package'}. Turn that on or off instead`
					: 'A workflow is part of what it came with';
			return [
				{ label: on_, disabledReason: why },
				{ label: move_, disabledReason: why },
				{ label: copy_, disabledReason: why },
				{ sep: true, label: '' },
				{ label: off_, disabledReason: why },
			];
		}

		if (row.pkg) {
			const one = PKG_ONE_SCOPE;
			if (!here) {
				const elsewhere = [...row.byScope.keys()].map(scopeLabel).join(', ');
				return [
					{ label: on_, disabledReason: `${one}. It is installed in ${elsewhere}` },
					{ label: move_, disabledReason: one },
					{ label: copy_, disabledReason: one },
					{ sep: true, label: '' },
					{ label: off_, disabledReason: 'It isn’t here' },
					{ label: `Remove from ${where}…`, danger: true, disabledReason: 'It isn’t here' },
				];
			}
			const builtin = here.origin.source === 'builtin';
			return [
				{
					label: on_,
					disabledReason: here.state === 'disabled' ? undefined : 'Already on here',
					onSelect: () =>
						void run(`Turned on ${row.label}`, () => actions.pkgSetEnabled(here.id, true)),
				},
				{ label: move_, disabledReason: 'Already here' },
				{ label: copy_, disabledReason: 'Already here' },
				{ sep: true, label: '' },
				{
					label: off_,
					disabledReason: here.state === 'disabled' ? 'Already off here' : undefined,
					onSelect: () =>
						void run(`Turned off ${row.label}`, () => actions.pkgSetEnabled(here.id, false)),
				},
				{
					label: `Remove from ${where}…`,
					danger: true,
					disabledReason: builtin ? BUILTIN_REMOVE_REASON : undefined,
					onSelect: () => setConfirm(pkgUninstallRequest(row.label, here, where)),
				},
			];
		}

		const sk = row.storeKind;
		if (!sk) return [{ label: on_, disabledReason: 'This kind can’t be turned on or off by project' }];
		if (unknownReason) {
			return [
				{ label: on_, disabledReason: unknownReason },
				{ label: move_, disabledReason: unknownReason },
				{ label: copy_, disabledReason: unknownReason },
				{ sep: true, label: '' },
				{ label: off_, disabledReason: unknownReason },
				{ label: `Remove from ${where}…`, danger: true, disabledReason: unknownReason },
			];
		}
		const conflict = conflicts.get(row.key) ?? null;
		if (conflict && col.key === 'personal') return conflictPopItems(conflict);

		const src = moveSource(row, col.key);
		const mcBlock = moveCopyBlock(row, col.key);
		const target = claudeTarget(row, col.key);
		const disableReason = disableBlock(row, col.key);
		return [
			{
				label: on_,
				disabledReason: enableBlock(row, col.key),
				onSelect: () =>
					void run(`Turned on ${row.label} in ${where}`, () => actions.enable(sk, row.name, scope)),
			},
			{
				label: move_,
				sub: typeof src === 'string' ? undefined : `from ${scopeLabel(src.key)}`,
				disabledReason: mcBlock,
				onSelect: () => typeof src !== 'string' && setConfirm(moveRequest(row, sk, src, col.key)),
			},
			{
				label: copy_,
				sub: typeof src === 'string' ? undefined : `from ${scopeLabel(src.key)}`,
				disabledReason: mcBlock,
				onSelect: () => typeof src !== 'string' && setConfirm(copyRequest(row, sk, src, col.key)),
			},
			{ sep: true, label: '' },
			{
				label: off_,
				disabledReason: disableReason,
				onSelect: () =>
					void run(`Turned off ${row.label} in ${where}`, () => actions.disable(sk, row.name, scope)),
			},
			{
				label: `Remove from ${where}…`,
				danger: true,
				disabledReason: typeof target === 'string' ? target : undefined,
				onSelect: () =>
					typeof target !== 'string' && setConfirm(removeRequest(row, sk, col.key, target)),
			},
		];
	}

	function conflictPopItems(c: ScopeConflict): PopItem[] {
		const upd = updatePersonalRequest(c);
		const sk = c.row.storeKind;
		const target = claudeTarget(c.row, 'personal');
		return [
			{
				label: 'Replace my personal copy…',
				disabledReason: upd
					? undefined
					: !c.project
						? `The other copy (${c.shadowPath}) isn’t in a project Ikenga knows`
						: typeof target === 'string'
							? target
							: rootWhy(scopeKeyOf(c.project.scope)),
				onSelect: () => upd && setConfirm(upd),
			},
			{
				label: 'Remove my personal copy…',
				danger: true,
				disabledReason: typeof target === 'string' ? target : undefined,
				onSelect: () =>
					typeof target !== 'string' &&
					sk &&
					setConfirm(removeRequest(c.row, sk, 'personal', target)),
			},
		];
	}

	function enginePopItems(row: MatrixRow, engine: EngineId): PopItem[] {
		const on_ = `Turn on for ${engineName(engine)}`;
		const off_ = `Turn off for ${engineName(engine)}`;
		const sk = row.storeKind;
		if (row.pkg || !sk) {
			const why = row.pkg
				? 'A package sets itself up for your engines'
				: row.kind === 'schedule'
					? 'A scheduled job belongs to its package'
					: 'This kind can’t be turned on by engine';
			return [
				{ label: on_, disabledReason: why },
				{ label: off_, disabledReason: why },
			];
		}
		const dis = engineDisableTarget(row, engine);
		return [
			{
				label: on_,
				sub: 'in every project',
				disabledReason: engineEnableBlock(row, engine),
				onSelect: () =>
					void run(`Turned on ${row.label} for ${engineName(engine)}`, () =>
						actions.enableFor(engine, sk, row.name, 'workspace')
					),
			},
			{
				label: off_,
				sub: typeof dis === 'string' ? undefined : `in ${scopeLabel(dis.key)}`,
				disabledReason: typeof dis === 'string' ? dis : undefined,
				onSelect: () =>
					typeof dis !== 'string' &&
					void run(`Turned off ${row.label} for ${engineName(engine)}`, () =>
						actions.disableFor(engine, sk, row.name, wireOf(dis.key))
					),
			},
		];
	}

	function popFor(title: string, list: PopItem[]): OpenPop {
		const items = busy
			? list.map((it) => (it.sep ? it : { ...it, disabledReason: BUSY_REASON }))
			: list;
		return { id: title, title, items };
	}

	// ── Enable all (D-02: confirm, then apply). Targets are exactly the rows
	// whose own cell action is allowed, so "untouched" is true by construction.
	function enableAllScope(col: ScopeColumn): EnableTarget[] {
		const scope = wireOf(col.key);
		const targets: EnableTarget[] = [];
		for (const row of rows) {
			const here = row.byScope.get(col.key);
			if (row.pkg) {
				if (here?.state === 'disabled') {
					targets.push({ label: row.label, go: () => actions.pkgSetEnabled(here.id, true) });
				}
			} else if (row.storeKind && enableBlock(row, col.key) === undefined) {
				const sk = row.storeKind;
				targets.push({ label: row.label, go: () => actions.enable(sk, row.name, scope) });
			}
		}
		return targets;
	}
	function enableAllEngine(engine: EngineId): EnableTarget[] {
		const targets: EnableTarget[] = [];
		for (const row of rows) {
			if (row.pkg || !row.storeKind || engineEnableBlock(row, engine) !== undefined) continue;
			const sk = row.storeKind;
			targets.push({
				label: row.label,
				go: () => actions.enableFor(engine, sk, row.name, 'workspace'),
			});
		}
		return targets;
	}
	function enableAllReason(
		where: string,
		targets: EnableTarget[],
		scopeKey?: string
	): string | undefined {
		if (unknownReason) return unknownReason;
		const unscanned = scopeKey ? notScanned(scopeKey) : undefined;
		if (unscanned) return unscanned;
		if (targets.length === 0) return `Everything that can be on in ${where} already is`;
		return undefined;
	}
	// The latest target builders, so a confirmed Enable all re-checks the
	// current rows instead of trusting the list captured when it opened.
	const latest = useRef({ scope: enableAllScope, engine: enableAllEngine });
	latest.current = { scope: enableAllScope, engine: enableAllEngine };

	function askEnableAll(where: string, targets: EnableTarget[], recompute: () => EnableTarget[]) {
		setConfirm({
			title: `Turn on ${targets.length} ${targets.length === 1 ? 'thing' : 'things'} in ${where}?`,
			confirmLabel: 'Turn them on',
			body: (
				<>
					<p>{targets.map((t) => t.label).join(', ')}</p>
					<p>What is already on stays as it is, and nothing on disk is overwritten.</p>
				</>
			),
			run: async () => {
				const now = recompute();
				const was = targets.map((t) => t.label).join('\n');
				if (now.map((t) => t.label).join('\n') !== was) {
					throw new Error('Something changed since this was opened, so nothing was turned on. Look at the list again');
				}
				const failed: string[] = [];
				for (const t of now) {
					try {
						await t.go();
					} catch (e) {
						failed.push(`${t.label}: ${errText(e)}`);
					}
				}
				if (failed.length) {
					throw new Error(
						`${targets.length - failed.length} of ${targets.length} are on. Not done: ${failed.join('; ')}`
					);
				}
			},
		});
	}

	// ── Render ──
	const columns: Column[] =
		by === 'projects'
			? orderedScopes.map((col) => ({
					key: col.key,
					label: col.label,
					note: notScanned(col.key),
					loud: col.active || col.key === focusScope,
					targets: enableAllScope(col),
					again: () => latest.current.scope(col),
					cell: (row) =>
						scopeWords(row, col, conflicts.get(row.key) ?? null, cellUnknown(col)),
					menu: (row) => scopePopItems(row, col),
				}))
			: engineCols.map((e) => ({
					key: e,
					label: engineName(e),
					loud: false,
					targets: enableAllEngine(e),
					again: () => latest.current.engine(e),
					cell: (row) => engineWords(row, e, unknown),
					menu: (row) => enginePopItems(row, e),
				}));
	const missed = by === 'projects' ? orderedScopes.filter((c) => notScanned(c.key)) : [];
	const narrowed = group !== null || Boolean(search?.trim());

	const menuFor = (row: MatrixRow, col: Column): OpenPop => {
		const list = popFor(`${row.label}, ${col.label}`, col.menu(row));
		const item = row.items[0];
		return onOpenItem && item
			? {
					...list,
					items: [
						...list.items,
						{ sep: true, label: '' },
						{ label: `Open ${row.label}`, onSelect: () => onOpenItem(item) },
					],
				}
			: list;
	};

	return (
		<>
			<NgwaPage
				testId="ngwa-compare"
				title={by === 'projects' ? 'Compare across projects' : 'Compare across engines'}
				subtitle={
					by === 'projects'
						? 'Where each thing is, and which copy a session uses. Choose a cell to change it.'
						: 'What each engine can use, and how to fill a gap. Choose a cell to change it.'
				}
				actions={
					<>
						<Segmented
							label="Compare"
							value={by}
							options={[
								{ id: 'projects', label: 'Projects' },
								{ id: 'engines', label: 'Engines' },
							]}
							onChange={(b) => onBy?.(b)}
						/>
						<Segmented
							label="Show"
							value={onlyDifferent ? 'different' : 'all'}
							options={[
								{ id: 'all', label: isLoading ? 'All' : `All ${comparable.length}` },
								{
									id: 'different',
									label: isLoading ? 'Only differences' : `Only differences, ${different.length}`,
								},
							]}
							onChange={(v) => onOnlyDifferent?.(v === 'different')}
						/>
					</>
				}
			>
				<div className="flex flex-col gap-3 px-6 pb-4 empty:hidden">
					<NgwaServerLimits limits={limits} />
					{unreadable.map((s) => (
						<Note
							key={s.source}
							tone="danger"
							data-unreadable={s.source}
							title={`Couldn’t read all of ${sourceWord(s.source)}`}
							actions={
								onRetry && (
									<PanelButton kind="outline" onClick={onRetry}>
										Try again
									</PanelButton>
								)
							}
						>
							Things from there are missing from this list, not absent
							{unknown ? ', and nothing that adds or deletes files can be done until it is read' : ''}.{' '}
							{s.error}
						</Note>
					))}
					{missed.length > 0 && (
						<Note
							data-notscanned-note=""
							title={`${missed.map((c) => c.label).join(', ')} ${missed.length === 1 ? 'wasn’t' : 'weren’t'} read`}
						>
							So we don’t know what is in {missed.length === 1 ? 'it' : 'them'}, and can’t change it from
							here. {notScanned(missed[0]?.key ?? '')}
						</Note>
					)}
					{narrowed && onShowAll && (
						<p className="flex flex-wrap items-center gap-2 text-muted-foreground">
							Showing only {group ? GROUPS.find((g) => g.id === group)?.label.toLowerCase() : 'things'}
							{search?.trim() ? ` matching “${search.trim()}”` : ''}.
							<PanelButton kind="outline" onClick={onShowAll}>
								Show all
							</PanelButton>
						</p>
					)}
				</div>

				{isLoading ? (
					<div data-snapshot-loading>
						<Waiting>Looking for what is installed. The first time can take 2 minutes.</Waiting>
					</div>
				) : error ? (
					<div className="px-6">
						<Note
							tone="danger"
							title="Couldn’t read what is installed"
							actions={
								onRetry && (
									<PanelButton kind="outline" onClick={onRetry}>
										Try again
									</PanelButton>
								)
							}
						>
							{error.message}
						</Note>
					</div>
				) : columns.length === 0 ? (
					<p className="px-6 text-muted-foreground">
						No engine is set up yet. You can get one in the Store.
					</p>
				) : rows.length === 0 ? (
					<p className="px-6 text-muted-foreground" data-mempty>
						{onlyDifferent
							? `Everything is the same in every ${by === 'projects' ? 'project' : 'engine'}.`
							: 'Nothing to compare.'}
					</p>
				) : (
					<div className="overflow-x-auto border-t border-border-soft">
						<table className="w-full border-collapse text-left" aria-label="Where each thing is">
							<thead>
								<tr className="border-b border-border-soft align-top text-xs text-muted-foreground">
									<th scope="col" className="min-w-44 py-2.5 pl-6 pr-3 font-medium">
										Item
									</th>
									{columns.map((col) => {
										const why = enableAllReason(
											col.label,
											col.targets,
											by === 'projects' ? col.key : undefined
										);
										return (
											<th
												key={col.key}
												scope="col"
												data-col={col.key}
												data-notscanned={col.note ? '' : undefined}
												title={col.note}
												className="min-w-36 px-3 py-2.5 font-medium"
											>
												<span className={cn('block', col.loud && 'text-foreground')}>{col.label}</span>
												{why === undefined && (
													<button
														type="button"
														data-enall={col.key}
														disabled={busy}
														title={busy ? BUSY_REASON : undefined}
														onClick={() => askEnableAll(col.label, col.targets, col.again)}
														className="mt-0.5 rounded-[var(--radius-xs)] text-xs font-normal underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
													>
														Turn on all {col.targets.length}
													</button>
												)}
											</th>
										);
									})}
									{by === 'engines' && (
										<th scope="col" className="min-w-64 py-2.5 pl-3 pr-6 font-medium">
											What you can do
										</th>
									)}
								</tr>
							</thead>
							<tbody data-mbody>
								{rows.map((row) => (
									<tr key={row.key} data-row={row.key} className="border-b border-border-soft">
										<th scope="row" className="py-1.5 pl-6 pr-3 font-normal">
											<span className="flex items-center gap-3">
												<span aria-hidden className="text-muted-foreground">
													{kindIcon(row.kind)}
												</span>
												<span className="flex min-w-0 flex-col">
													<span className="text-sm font-medium [overflow-wrap:anywhere]">
														{row.label}
													</span>
													<span className="text-xs text-muted-foreground">{kindWord(row.kind)}</span>
												</span>
											</span>
										</th>
										{columns.map((col) => {
											const id = `${row.key}|${col.key}`;
											const words = col.cell(row);
											const isOpen = openCell?.id === id;
											return (
												<td key={col.key} className="px-1 py-1.5">
													<Cell
														id={id}
														words={words}
														label={`${row.label} in ${col.label}: ${
															words.text === UNKNOWN ? 'not known' : words.text
														}`}
														open={isOpen}
														onOpen={() =>
															setOpenCell(
																isOpen
																	? null
																	: { id, rowKey: row.key, col: col.key, engine: by === 'engines' }
															)
														}
														pop={isOpen ? menuFor(row, col) : null}
														onClosePop={closePop}
													/>
												</td>
											);
										})}
										{by === 'engines' && (
											<td className="py-1.5 pl-3 pr-6">
												<Advice
													row={row}
													missing={engineCols.filter((e) => engineMark(row, e, unknown) === 'none')}
													block={engineEnableBlock}
													busy={busy}
													unknown={unknown}
													onTurnOn={(e) => {
														const sk = row.storeKind;
														if (!sk) return;
														void run(`Turned on ${row.label} for ${engineName(e)}`, () =>
															actions.enableFor(e, sk, row.name, 'workspace')
														);
													}}
												/>
											</td>
										)}
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}

				{!isLoading && !error && (
					<div className="flex flex-col gap-1.5 px-6 py-5 text-xs text-muted-foreground" data-notes>
						{by === 'projects' ? (
							<>
								<p>
									<b className="font-medium text-foreground">Personal copy</b> means the project has none
									of its own, so it uses the one from Every project.
								</p>
								<p>
									<b className="font-medium text-foreground">{UNKNOWN}</b> means we don’t know.
								</p>
								<p>Engines and services work everywhere, so they aren’t listed here.</p>
							</>
						) : (
							<>
								{engineCols.includes('codex') && engineCols.includes('gemini') && (
									<p>
										Codex and Gemini read skills from the same folder. Turning a skill on or off for one
										does the same for the other.
									</p>
								)}
								<p>Packages aren’t listed. Each one sets itself up for your engines.</p>
								{hiddenEngines.map((e) => (
									<p key={e} data-enginefoot={e}>
										{engineName(e)} isn’t set up, so it has no column.{' '}
										<button
											type="button"
											data-act="installengine"
											onClick={actions.openStore}
											className="rounded-[var(--radius-xs)] text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
										>
											Get it in the Store
										</button>
									</p>
								))}
							</>
						)}
						{by === 'projects' && unregistered.length > 0 && (
							<p data-unregistered>
								Some things are in projects Ikenga doesn’t list, so they have no column:{' '}
								{unregistered.map((k) => k.replace(/^project:/, '')).join(', ')}
							</p>
						)}
					</div>
				)}
				{status && (
					<p
						role="status"
						data-mstatus
						className={cn(
							'sticky bottom-0 border-t border-border bg-[var(--bg-surface)] px-6 py-2',
							status.tone === 'err' && 'text-[var(--danger-text)]'
						)}
					>
						{status.text}
					</p>
				)}
			</NgwaPage>

			<NgwaConfirmDialog
				request={confirm}
				onClose={(result) => {
					const title = (confirm?.title ?? '').replace(/\?$/, '');
					setConfirm(null);
					setOpenCell(null);
					if (result?.ok) setStatus({ tone: 'ok', text: `Done: ${title}` });
					else if (result && !result.ok)
						setStatus({ tone: 'err', text: `Not done: ${title}. ${result.error}` });
				}}
			/>
		</>
	);
}

interface Column {
	key: string;
	label: string;
	/** Why it couldn't be read. */
	note?: string;
	loud: boolean;
	targets: EnableTarget[];
	again: () => EnableTarget[];
	cell: (row: MatrixRow) => CellWords;
	menu: (row: MatrixRow) => PopItem[];
}

const UNKNOWN = '—';

interface CellWords {
	mark: CellMark;
	text: string;
	/** A second line: which copy. */
	sub?: string;
	/** This place has something of its own, on or off. */
	own: boolean;
}

/** What a session there gets, in words. */
export function scopeWords(
	row: MatrixRow,
	col: ScopeColumn,
	conflict: ScopeConflict | null,
	unknown: boolean
): CellWords {
	const mark = scopeMark(row, col.key, conflict, unknown);
	if (mark === 'unknown') return { mark, text: UNKNOWN, own: false };
	const own = row.byScope.has(col.key);
	if (col.key === 'personal') {
		if (mark === 'none') return { mark, text: 'Not here', own };
		if (mark === 'off') return { mark, text: 'Off', own };
		const hiddenIn = [...row.byScope.keys()].filter((k) => k !== 'personal').length;
		return { mark, text: conflict ? `On, hidden in ${hiddenIn}` : 'On', own };
	}
	if (own) {
		return { mark, text: mark === 'off' ? 'Off' : 'On', sub: row.byScope.get(col.key)?.version ?? undefined, own };
	}
	const personal = scopeMark(row, 'personal', conflict, false);
	if (personal === 'none') return { mark, text: 'Not here', own };
	return { mark, text: personal === 'off' ? 'Off' : 'Personal copy', own };
}

function engineWords(row: MatrixRow, engine: EngineId, unknown: boolean): CellWords {
	const mark = engineMark(row, engine, unknown);
	if (mark === 'unknown') return { mark, text: UNKNOWN, own: false };
	return { mark, text: mark === 'none' ? 'Not here' : 'On', own: mark !== 'none' };
}

/** How to give an engine what it lacks, or why it can't have it. */
function Advice({
	row,
	missing,
	block,
	busy,
	unknown,
	onTurnOn,
}: {
	row: MatrixRow;
	missing: EngineId[];
	block: (row: MatrixRow, engine: EngineId) => string | undefined;
	busy: boolean;
	unknown: boolean;
	onTurnOn: (e: EngineId) => void;
}) {
	if (unknown) return <span className="text-muted-foreground">{UNKNOWN}</span>;
	if (missing.length === 0) return <span className="text-muted-foreground">Nothing to do</span>;
	return (
		<ul className="flex flex-col gap-1.5">
			{missing.map((e) => {
				const why = block(row, e);
				return (
					<li key={e} className="flex flex-wrap items-center justify-between gap-2">
						<span className="min-w-0 flex-1 basis-40 text-muted-foreground">
							{why ? `${why}.` : `${engineName(e)} can use it too, in every project.`}
						</span>
						{!why && (
							<PanelButton
								kind="outline"
								data-turn-on={`${row.key}|${e}`}
								disabled={busy}
								title={busy ? BUSY_REASON : undefined}
								onClick={() => onTurnOn(e)}
							>
								Turn on for {engineName(e)}
							</PanelButton>
						)}
					</li>
				);
			})}
		</ul>
	);
}

function Cell({
	id,
	words,
	label,
	open,
	onOpen,
	pop,
	onClosePop,
}: {
	id: string;
	words: CellWords;
	label: string;
	open: boolean;
	onOpen: () => void;
	pop: OpenPop | null;
	onClosePop: () => void;
}) {
	const btnRef = useRef<HTMLButtonElement>(null);
	return (
		<div className="cellwrap relative">
			<button
				ref={btnRef}
				type="button"
				data-cell={id}
				data-mark={words.mark}
				aria-haspopup="menu"
				aria-expanded={open}
				aria-label={label}
				onClick={onOpen}
				className={cn(
					'flex min-h-8 w-full flex-col justify-center rounded-[var(--radius-sm)] px-2 py-1 text-left outline-none hover:bg-[var(--bg-raised)] focus-visible:ring-2 focus-visible:ring-ring',
					open && 'bg-[var(--bg-raised)] ring-1 ring-[var(--edge)]',
					!(words.own && words.mark !== 'off') && 'text-muted-foreground',
					words.mark === 'conflict' && 'text-[var(--achievement-text)]'
				)}
			>
				{words.text}
				{words.sub && <span className="text-xs text-muted-foreground">{words.sub}</span>}
			</button>
			{pop && <NgwaPopMenu pop={pop} anchor={btnRef} onClose={onClosePop} className="cellmenu" />}
		</div>
	);
}
