// The Store: what your agents could use, grouped by kind, updates on top.
//
// The sidebar's filters arrive as `filter`. Picking a row reads that thing's
// own description file and shows, beside the list, what it would be able to
// do; Install opens the install sheet (`install-sheet.tsx`), where it is
// allowed and given a place. An update that asks for something new opens its
// own review instead of failing.
//
// The registry index lists only name, version, kind and description. What a
// package asks for is in its own file, read when it is picked, and until then
// this doesn't guess.

import type { NgwaItem, NgwaKind } from '@ikenga/contract';
import { type ReactNode, useMemo, useRef, useState } from 'react';
import { ErrorState, LoadingState } from '@/components/states';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/components/ui/utils';
import { type NgwaCatalogRow, type NgwaStoreEntry, storeName } from '@/lib/ngwa/enrichment';
import { useInstallRun } from '@/lib/ngwa/install-progress';
import { kindIcon } from '@/lib/ngwa/kind-icon';
import { GROUPS } from '@/lib/ngwa/location';
import { type StoreRouteCaps, storeInstallRoute } from '@/lib/ngwa/store-install-route';
import type { StoreInstallScope } from '@/lib/ngwa/use-store-install';
import {
	cancelStoreInstall,
	isNeedsApproval,
	type PrimitiveInstallOutcome,
	type PrimitiveInstallStage,
	pkgProjectTarget,
} from '@/lib/ngwa/use-store-install';
import {
	catalogFacets,
	passesStoreFilter,
	registryFacets,
	type StoreFilter,
} from '@/lib/ngwa/use-store-rows';
import type { UpdateApprovals } from '@/lib/ngwa/use-update-approvals';
import {
	type ConsentDep,
	catalogPin,
	type PrimitiveCatalogEntry,
	resolveCatalogClosure,
	shortSha,
} from '@/lib/registry/primitives';
import { formatRelativeTime } from '@/lib/relative-time';
import type { ClaudeStoreEntry, ClaudeStoreKind, ResolvedSource } from '@/lib/tauri-cmd';
import { NOT_AVAILABLE_ON_SERVER_YET } from '@/lib/transport/unavailable';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { InstallProgressRow } from './install-progress-row';
import { NgwaPage, Note } from './ngwa-page';
import { AddUrlSheet, CatalogSheet } from './ngwa-store-primitives';
import { NgwaTrustSheet } from './ngwa-trust-sheet';
import {
	manifestOf,
	type PendingAction,
	type StoreDetailLoader,
	useStoreDetail,
} from './store-detail-query';
import { StorePanel } from './store-panel';
import './ngwa.css';

export type { StoreDetailLoader, StoreInstallScope };

export interface NgwaStoreSurfaceProps {
	catalog: NgwaStoreEntry[];
	/** Reason a registry PACKAGE's install/update is disabled on this host (e.g.
	 *  "Packages are installed by the server operator"). Also the fallback for
	 *  the primitive controls when {@link primitiveDisabledReason} is not given. */
	disabledReason?: string;
	/** Reason an Ọba PRIMITIVE's (catalog row / pasted URL) install/update is
	 *  disabled, when it differs from {@link disabledReason}. */
	primitiveDisabledReason?: string;
	/** A reason a pasted install source cannot be installed on this host (a
	 *  local path in a browser session: "Local installs are desktop-only"), or
	 *  `null`. Shown in the Add-from-URL sheet instead of letting Resolve fail. */
	sourceBlock?: (raw: string) => string | null;
	isLoading?: boolean;
	/** The Ngwa snapshot failed: what is installed is unknown, so no row can
	 *  say installed / update / install. Not a registry outage. */
	error?: Error | null;
	/** Re-read the snapshot (the snapshot error state's one next action). */
	onRetry?: () => void;
	/**
	 * Detail-file loader for the selected row. Absent (e.g. the index hasn't
	 * loaded) → the sheet can't read the closure or permissions, so Install
	 * stays disabled.
	 */
	loadDetail?: StoreDetailLoader;
	/** Display name of the active project — the default install target. */
	activeProjectName?: string;
	/** Id of the active project. When it is the Default project a pkg has no
	 *  project target: it installs to personal (DEC-71). */
	activeProjectId?: string | null;
	/** Install to a scope. A returned promise drives the foot's "Registering"
	 *  state; a rejection is shown in the sheet foot. */
	onInstall?: (entry: NgwaStoreEntry, scope: StoreInstallScope) => void | Promise<unknown>;
	/** Update one installed pkg to `latestVersion`; same promise contract. */
	onUpdate?: (entry: NgwaStoreEntry) => void | Promise<unknown>;
	/** Update every pending entry after the review dialog is confirmed. */
	onUpdateAll?: (entries: NgwaStoreEntry[]) => void | Promise<unknown>;
	/**
	 * Where an update held back for new permissions goes (`NeedsApprovalError`
	 * from `onUpdate` / `onUpdateAll`): the route's `useUpdateApprovals()`,
	 * whose modal it mounts. Absent → the hold reads as a failure.
	 */
	updateApprovals?: Pick<UpdateApprovals, 'pending' | 'request' | 'review'>;

	// ── R57 · git / npx primitives ──
	/** Signed-catalog rows, listed after the registry pkgs (Q2 duplicates
	 *  already folded into their registry row). */
	primitives?: NgwaCatalogRow[];
	/** The whole signed catalog (closures resolve against it). */
	catalogEntries?: PrimitiveCatalogEntry[];
	/** The vault as listed now (the closure's "already installed"). */
	vault?: ClaudeStoreEntry[];
	/** `verified` = the remote, minisign-verified; `seed` = the bundled copy
	 *  (remote absent); `error` = the remote failed to verify — nothing from
	 *  it is listed, and the seed is never substituted. */
	catalogStatus?: 'loading' | 'verified' | 'seed' | 'error';
	catalogError?: string | null;
	onRecheckCatalog?: () => void;
	onInstallPrimitive?: (
		row: NgwaCatalogRow,
		scope: StoreInstallScope,
		onStage: (s: PrimitiveInstallStage) => void
	) => Promise<PrimitiveInstallOutcome>;
	/** Q4: move a catalog install to its catalog pin. */
	onUpdatePrimitive?: (row: NgwaCatalogRow) => Promise<unknown>;
	/** Add from URL: the dry-run resolve (N-B). */
	onResolveSource?: (
		url: string,
		opts: { kind: ClaudeStoreKind | null; name: string | null; gitRef: string | null }
	) => Promise<ResolvedSource>;
	/** Add from URL: install what was resolved, pinned, then place it. */
	onInstallResolved?: (
		resolved: ResolvedSource,
		scope: StoreInstallScope,
		onStage: (s: PrimitiveInstallStage) => void
	) => Promise<PrimitiveInstallOutcome>;
	/** Done state's "Open in Installed". */
	onOpenInstalled?: (name: string) => void;
	/** Open Add from URL on mount (the `ngwa.add-from-url` command). */
	initialAddUrl?: boolean;
	/** The sidebar's filters. */
	filter?: StoreFilter;
	/** The registry's list couldn't be fetched or checked. */
	indexError?: Error | null;
	/** When the list on screen was fetched, epoch ms. */
	indexCheckedAt?: number | null;
	/** Fetch the list again. */
	onRecheckIndex?: () => void;
	/** Nothing matched: make one instead. */
	onCreate?: () => void;
	/** Open this row's sheet on mount (Health's "Reinstall from registry"). */
	initialSelectedId?: string | null;
}

function errText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/** True when `r` is a thenable (the handler returned a promise). */
function isPromise(r: unknown): r is Promise<unknown> {
	return Boolean(r) && typeof (r as Promise<unknown>).then === 'function';
}

const NO_FILTER: StoreFilter = {};
const NO_PRIMITIVES: NgwaCatalogRow[] = [];
const NO_CATALOG: PrimitiveCatalogEntry[] = [];
const NO_VAULT: ClaudeStoreEntry[] = [];

export function NgwaStoreSurface({
	catalog,
	isLoading = false,
	error = null,
	onRetry,
	loadDetail,
	activeProjectName,
	activeProjectId,
	onInstall,
	onUpdate,
	onUpdateAll,
	updateApprovals,
	primitives = NO_PRIMITIVES,
	catalogEntries = NO_CATALOG,
	vault = NO_VAULT,
	catalogStatus,
	catalogError = null,
	onRecheckCatalog,
	onInstallPrimitive,
	onUpdatePrimitive,
	onResolveSource,
	onInstallResolved,
	onOpenInstalled,
	initialAddUrl = false,
	initialSelectedId = null,
	disabledReason,
	primitiveDisabledReason,
	sourceBlock,
	filter = NO_FILTER,
	indexError = null,
	indexCheckedAt = null,
	onRecheckIndex,
	onCreate,
}: NgwaStoreSurfaceProps) {
	// The primitive controls (catalog rows, the Add-from-URL sheet) read their
	// own reason; absent, they share the package one.
	const primReason = primitiveDisabledReason ?? disabledReason;
	const [selectedId, setSelectedId] = useState<string | null>(initialSelectedId);
	// R57: Add from URL occupies the sheet column; `seed` is the Source it
	// opens with (an empty search hands its query over), `n` remounts it.
	const [addUrl, setAddUrl] = useState<{ seed: string; n: number } | null>(
		initialAddUrl ? { seed: '', n: 0 } : null
	);
	const openAddUrl = (seed = '') => {
		setSelectedId(null);
		setAddUrl((a) => ({ seed, n: (a?.n ?? 0) + 1 }));
	};
	const selectRow = (id: string) => {
		setAddUrl(null);
		setSelectedId(id);
	};
	const [reviewOpen, setReviewOpen] = useState(false);
	const [trustReviewItem, setTrustReviewItem] = useState<NgwaItem | null>(null);
	// In-flight install/update per entry, and its last failure. Lifted here so
	// a row's Update and the sheet foot show the same real promise.
	const [pending, setPending] = useState<Record<string, PendingAction>>({});
	const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
	const [updateAllBusy, setUpdateAllBusy] = useState(false);
	const [updateAllError, setUpdateAllError] = useState<string | null>(null);

	async function runAction(entry: NgwaStoreEntry, kind: PendingAction, fn: () => unknown) {
		if (pending[entry.id]) return;
		setActionErrors(({ [entry.id]: _drop, ...rest }) => rest);
		let result: unknown;
		try {
			result = fn();
		} catch (e) {
			setActionErrors((m) => ({ ...m, [entry.id]: errText(e) }));
			return;
		}
		if (!isPromise(result)) return;
		setPending((m) => ({ ...m, [entry.id]: kind }));
		try {
			await result;
		} catch (e) {
			// Held for approval is not a failure: the review opens instead.
			if (isNeedsApproval(e) && updateApprovals) updateApprovals.request(e.approvals);
			else setActionErrors((m) => ({ ...m, [entry.id]: errText(e) }));
		} finally {
			setPending(({ [entry.id]: _drop, ...rest }) => rest);
		}
	}

	// The last attempt per entry, so a failed row's Retry repeats it exactly
	// (same scope for an install).
	const lastAttempt = useRef<Record<string, () => void>>({});
	function attempt(entry: NgwaStoreEntry, kind: PendingAction, fn: () => unknown) {
		const go = () => void runAction(entry, kind, fn);
		lastAttempt.current[entry.id] = go;
		go();
	}
	// Where a registry row installs from on this host: the pkg kernel (the
	// desktop), the Ọba path for a skill / bundle the signed catalog also lists
	// (a browser session), or nowhere (see `store-install-route.ts`).
	const routeCaps = useMemo<StoreRouteCaps>(
		() => ({ pkg: Boolean(onInstall), oba: Boolean(onInstallPrimitive), reason: disabledReason }),
		[onInstall, onInstallPrimitive, disabledReason]
	);
	const install =
		onInstall || onInstallPrimitive
			? (entry: NgwaStoreEntry, scope: StoreInstallScope) =>
					attempt(entry, 'install', () => {
						const route = storeInstallRoute(entry, routeCaps, null, vault);
						if (route.via === 'oba') return onInstallPrimitive?.(route.row, scope, () => {});
						if (route.via === 'pkg') return onInstall?.(entry, scope);
						throw new Error(route.reason);
					})
			: undefined;
	const update = onUpdate
		? (entry: NgwaStoreEntry) => {
				// The foot is where progress and failures read, so open the row.
				selectRow(entry.id);
				attempt(entry, 'update', () => onUpdate(entry));
			}
		: undefined;
	const retry = (entry: NgwaStoreEntry) => lastAttempt.current[entry.id]?.();

	// R57 · Q4: a catalog install moves to its catalog pin. Same pending /
	// error bookkeeping as a registry update, keyed by the row id.
	async function runPrimitiveUpdate(row: NgwaCatalogRow) {
		if (!onUpdatePrimitive || pending[row.id]) return;
		setActionErrors(({ [row.id]: _drop, ...rest }) => rest);
		setPending((m) => ({ ...m, [row.id]: 'update' }));
		try {
			await onUpdatePrimitive(row);
		} catch (e) {
			setActionErrors((m) => ({ ...m, [row.id]: errText(e) }));
		} finally {
			setPending(({ [row.id]: _drop, ...rest }) => rest);
		}
	}
	const updatePrimitive = onUpdatePrimitive
		? (row: NgwaCatalogRow) => {
				selectRow(row.id);
				void runPrimitiveUpdate(row);
			}
		: undefined;

	const updateEntries = useMemo(() => catalog.filter((c) => c.isUpdate), [catalog]);
	// Held for approval and still an update (an approve elsewhere drops it).
	const approvalsPending = useMemo(
		() =>
			(updateApprovals?.pending ?? []).filter((p) =>
				updateEntries.some((e) => e.id === p.entry.id)
			),
		[updateApprovals?.pending, updateEntries]
	);
	// Q4: catalog installs whose pin moved join the strip; hook / MCP entries
	// can't be updated in place, so `isUpdate` is never set on them.
	const primitiveUpdates = useMemo(() => primitives.filter((r) => r.isUpdate), [primitives]);
	const updateCount = updateEntries.length + primitiveUpdates.length;
	const canUpdateAll =
		(updateEntries.length === 0 || Boolean(onUpdateAll)) &&
		(primitiveUpdates.length === 0 || Boolean(onUpdatePrimitive)) &&
		updateCount > 0;

	async function updateAll() {
		if (!canUpdateAll || updateAllBusy) return;
		setUpdateAllError(null);
		const failures: string[] = [];
		let registryRun: unknown;
		try {
			registryRun = updateEntries.length && onUpdateAll ? onUpdateAll(updateEntries) : undefined;
		} catch (e) {
			failures.push(errText(e));
		}
		const ids = [...updateEntries.map((e) => e.id), ...primitiveUpdates.map((r) => r.id)];
		if (!isPromise(registryRun) && primitiveUpdates.length === 0) {
			if (failures.length) setUpdateAllError(failures.join('; '));
			return;
		}
		setUpdateAllBusy(true);
		setPending((m) => ({ ...m, ...Object.fromEntries(ids.map((id) => [id, 'update'])) }));
		try {
			if (isPromise(registryRun)) {
				try {
					await registryRun;
				} catch (e) {
					if (isNeedsApproval(e) && updateApprovals) {
						// Held rows go to the review; only real failures stay here.
						updateApprovals.request(e.approvals);
						if (e.failures.length) {
							failures.push(
								`${e.failures.length} of ${updateEntries.length} failed — ${e.failures.join('; ')}`
							);
						}
					} else {
						failures.push(errText(e));
					}
				}
			}
			// One failing primitive must not stop the rest (batch-updater rule).
			for (const row of primitiveUpdates) {
				try {
					await onUpdatePrimitive?.(row);
				} catch (e) {
					failures.push(`${row.name}: ${errText(e)}`);
				}
			}
			if (failures.length) setUpdateAllError(failures.join('; '));
		} finally {
			setUpdateAllBusy(false);
			setPending((m) => {
				const next = { ...m };
				for (const id of ids) delete next[id];
				return next;
			});
		}
	}

	const filtered = useMemo(
		() => catalog.filter((c) => passesStoreFilter(registryFacets(c), filter)),
		[catalog, filter]
	);
	const filteredPrimitives = useMemo(
		() => primitives.filter((r) => passesStoreFilter(catalogFacets(r), filter)),
		[primitives, filter]
	);

	// R57: the closure of each catalog row, read from the catalog (no fetch).
	const installedKeys = useMemo(() => new Set(vault.map((e) => `${e.kind}:${e.name}`)), [vault]);
	const closures = useMemo(() => {
		const m = new Map<string, ConsentDep[]>();
		for (const r of primitives) {
			m.set(r.id, resolveCatalogClosure(r.entry, catalogEntries, installedKeys));
		}
		return m;
	}, [primitives, catalogEntries, installedKeys]);

	// D-02: nothing is selected until the user picks a row — the sheet then
	// reads that row's closure and permissions. A selection survives the
	// filters (the design keeps the sheet open while you narrow the list).
	const selectedEntry = useMemo(
		() => (selectedId ? (catalog.find((c) => c.id === selectedId) ?? null) : null),
		[catalog, selectedId]
	);
	const selectedPrimitive = useMemo(
		() => (selectedId ? (primitives.find((r) => r.id === selectedId) ?? null) : null),
		[primitives, selectedId]
	);

	const projectLabel = activeProjectName || 'this project';
	// DEC-71: pkg scope has no Default project — with Default active a pkg's
	// target is personal. Primitives keep the project label: Ọba places them
	// in the project's own root.
	const pkgTargetLabel = pkgProjectTarget(activeProjectId, projectLabel);
	const total = catalog.length + primitives.length;
	const shownCount = filtered.length + filteredPrimitives.length;
	const narrowed = shownCount !== total;
	const search = filter.search?.trim() ?? '';
	const checked = indexCheckedAt ? formatRelativeTime(indexCheckedAt, Date.now()) : null;
	// A list that fails its check is not shown, not even an older copy's rows.
	const forged = indexError !== null && /signature|verif|minisign/i.test(indexError.message);

	const unreachable =
		indexError !== null && /fetch|network|offline|timed? ?out|load failed|\b(4|5)\d\d\b/i.test(indexError.message);
	const listed = forged ? [] : filtered;

	// Updates first, each once; then every kind with something in it.
	const groups = [
		{
			id: 'updates',
			label: 'Updates',
			registry: listed.filter((e) => e.isUpdate),
			primitives: filteredPrimitives.filter((r) => r.isUpdate),
		},
		...GROUPS.map((g) => ({
			id: g.id as string,
			label: g.label,
			registry: listed.filter((e) => !e.isUpdate && g.kinds.includes(e.kind)),
			primitives: filteredPrimitives.filter((r) => !r.isUpdate && g.kinds.includes(r.kind)),
		})),
	].filter((g) => g.registry.length + g.primitives.length > 0);

	const side = addUrl ? (
		<AddUrlSheet
			key={`addurl:${addUrl.n}`}
			initialSource={addUrl.seed}
			projectLabel={projectLabel}
			catalog={catalogEntries}
			installedKeys={installedKeys}
			disabledReason={primReason}
			sourceBlock={sourceBlock}
			onClose={() => setAddUrl(null)}
			onResolve={onResolveSource}
			onInstall={onInstallResolved}
			onOpenInstalled={onOpenInstalled}
		/>
	) : selectedPrimitive ? (
		<CatalogSheet
			key={selectedPrimitive.id}
			row={selectedPrimitive}
			closure={closures.get(selectedPrimitive.id) ?? []}
			projectLabel={projectLabel}
			onClose={() => setSelectedId(null)}
			onInstall={onInstallPrimitive}
			onUpdate={updatePrimitive}
			updating={Boolean(pending[selectedPrimitive.id])}
			updateError={actionErrors[selectedPrimitive.id] ?? null}
			onRecheckCatalog={onRecheckCatalog}
			onOpenInstalled={onOpenInstalled}
			disabledReason={primReason}
		/>
	) : selectedEntry ? (
		<StorePanel
			key={`${selectedEntry.id}@${selectedEntry.latestVersion}`}
			entry={selectedEntry}
			loadDetail={loadDetail}
			projectLabel={pkgTargetLabel}
			onClose={() => setSelectedId(null)}
			onInstall={install}
			onUpdate={update}
			pendingAction={pending[selectedEntry.id] ?? null}
			actionError={actionErrors[selectedEntry.id] ?? null}
			onRetry={lastAttempt.current[selectedEntry.id] ? () => retry(selectedEntry) : undefined}
			onReviewApproval={
				approvalsPending.some((p) => p.entry.id === selectedEntry.id)
					? () => updateApprovals?.review()
					: undefined
			}
			onReviewTrust={setTrustReviewItem}
			disabledReason={disabledReason}
			routeCaps={routeCaps}
			vault={vault}
			catalogEntries={catalogEntries}
			installedKeys={installedKeys}
		/>
	) : null;

	return (
		<>
			<NgwaPage
				testId="ngwa-store"
				title="Store"
				subtitle={
					isLoading || error || total === 0 ? null : (
						<span data-store-count>
							{narrowed
								? `${shownCount} of ${total} things your agents could use`
								: `${total} ${total === 1 ? 'thing' : 'things'} your agents could use`}
							{checked && !indexError ? `. List checked ${checked}.` : '.'}
						</span>
					)
				}
				actions={
					onResolveSource && (
						<PanelButton
							kind="outline"
							data-addurl=""
							aria-expanded={addUrl !== null}
							onClick={() => openAddUrl('')}
						>
							Add from URL
						</PanelButton>
					)
				}
				sideLabel="Selected in the Store"
				side={side && <div className="flex min-h-0 flex-1 flex-col" data-storesheet="">{side}</div>}
			>
				<div className="flex flex-col gap-3 px-6 pb-4 empty:hidden">
					{indexError && (
						<Note
							tone={forged ? 'danger' : 'plain'}
							data-index-error={forged ? 'signature' : 'offline'}
							title={
								forged
									? 'The Store list doesn’t match its signature'
									: unreachable
										? 'Can’t reach the Store'
										: 'The Store’s list can’t be read'
							}
							actions={
								onRecheckIndex && (
									<PanelButton kind="outline" onClick={onRecheckIndex}>
										Try again
									</PanelButton>
								)
							}
						>
							{forged
								? 'It may have been changed on the way here, so you can’t install or update from it. A network that inspects traffic can cause this. What you have installed keeps working.'
								: catalog.length > 0 && checked
									? `This is the list from ${checked}. You can read it. Installing needs a connection.`
									: unreachable
										? 'Its list needs a connection. What you have installed keeps working.'
										: 'What you have installed keeps working.'}
							<details className="pt-1">
								<summary className="cursor-pointer rounded-[var(--radius-xs)] text-xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
									Details
								</summary>
								<code className="font-mono text-xs">{indexError.message}</code>
							</details>
						</Note>
					)}
					{catalogStatus === 'error' && (
						<Note
							data-catalog-unavailable=""
							title="Things from git and npx aren’t listed"
							actions={
								onRecheckCatalog && (
									<PanelButton kind="outline" onClick={onRecheckCatalog}>
										Try again
									</PanelButton>
								)
							}
						>
							Their list couldn’t be checked{catalogError ? `: ${catalogError}` : ''}. A list that fails
							its check is never shown.
						</Note>
					)}
					{updateAllError && (
						<Note tone="danger" title="Some updates didn’t finish" data-update-failures="">
							{updateAllError}
						</Note>
					)}
				</div>

				{isLoading && (
					<LoadingState data-state="ngwa-store-loading" fill heading="Getting the list" />
				)}
				{!isLoading && error && (
					<ErrorState
						data-state="ngwa-store-snapshot-error"
						fill
						heading="Can’t tell what is installed"
						body={error.message}
						action={onRetry ? { label: 'Try again', onClick: onRetry } : undefined}
					/>
				)}

				{!isLoading && !error && shownCount === 0 && !(indexError && total === 0) && (
					<div className="flex flex-col items-start gap-3 px-6" data-store-empty>
						<p className="text-sm font-semibold">
							{search ? `Nothing in the Store matches “${search}”` : 'Nothing here'}
						</p>
						<p className="max-w-[60ch] text-muted-foreground">
							If you know where it lives, add it from a git address or an npx name. An agent can also
							write it for you.
						</p>
						<div className="flex flex-wrap gap-2">
							{onResolveSource && (
								<PanelButton
									kind="outline"
									data-addurl-empty=""
									onClick={() => openAddUrl(search)}
								>
									Add from URL
								</PanelButton>
							)}
							{onCreate && (
								<PanelButton kind="outline" onClick={onCreate}>
									Create it
								</PanelButton>
							)}
						</div>
					</div>
				)}

				{!isLoading && !error && (
					<div data-slist data-ngwa-rows="">
						{groups.map((g) => (
							<section key={g.id} aria-label={g.label} data-group={g.id} className="pb-5">
								<div className="flex flex-wrap items-center justify-between gap-2 px-6 pb-2">
									<h2 className="text-sm font-semibold">{g.label}</h2>
									{g.id === 'updates' && canUpdateAll && (
										<div className="flex flex-wrap items-center gap-2" data-updates>
											{approvalsPending.length > 0 && (
												<>
													<span
														role="status"
														data-update-approvals
														className="text-[13px] text-[var(--achievement-text)]"
													>
														{approvalsPending.length === 1
															? '1 asks for something new'
															: `${approvalsPending.length} ask for something new`}
													</span>
													<PanelButton
														kind="outline"
														data-review-approvals=""
														onClick={() => updateApprovals?.review()}
													>
														Review
													</PanelButton>
												</>
											)}
											<PanelButton
												kind="outline"
												data-update-all=""
												disabled={updateAllBusy}
												aria-busy={updateAllBusy || undefined}
												onClick={() => setReviewOpen(true)}
											>
												{updateAllBusy ? 'Updating…' : `Update all ${updateCount}`}
											</PanelButton>
										</div>
									)}
								</div>
								<ul className="border-t border-border-soft">
									{g.registry.map((entry) => (
										<StoreRow
											key={entry.id}
											entry={entry}
											selected={selectedEntry?.id === entry.id}
											onSelect={() => selectRow(entry.id)}
											onUpdate={update}
											busy={Boolean(pending[entry.id])}
											onRetry={lastAttempt.current[entry.id] ? () => retry(entry) : undefined}
											disabledReason={disabledReason}
											routeCaps={routeCaps}
											vault={vault}
										/>
									))}
									{g.primitives.map((row) => (
										<ListRow
											key={row.id}
											id={row.id}
											kind={row.kind}
											name={row.name}
											detail={
												row.isUpdate
													? `${shortSha(row.installed?.version)} to ${shortSha(catalogPin(row.entry)?.sha ?? null)}`
													: row.description
											}
											from={`${row.source === 'git' ? 'Git' : 'npx'}, unsigned`}
											selected={selectedPrimitive?.id === row.id}
											busy={Boolean(pending[row.id])}
											onSelect={() => selectRow(row.id)}
											state={
												row.isUpdate ? (
													<PanelButton
														kind="outline"
														disabled={!updatePrimitive || Boolean(pending[row.id])}
														title={
															updatePrimitive
																? undefined
																: (primReason ?? NOT_AVAILABLE_ON_SERVER_YET)
														}
														onClick={() => updatePrimitive?.(row)}
													>
														{pending[row.id] ? 'Updating…' : 'Update'}
													</PanelButton>
												) : row.installed ? (
													<Installed />
												) : null
											}
										/>
									))}
								</ul>
							</section>
						))}
					</div>
				)}
			</NgwaPage>

			<UpdatesReviewDialog
				open={reviewOpen}
				entries={updateEntries}
				primitives={primitiveUpdates}
				onCancel={() => setReviewOpen(false)}
				onConfirm={() => {
					setReviewOpen(false);
					void updateAll();
				}}
			/>

			<NgwaTrustSheet
				open={Boolean(trustReviewItem)}
				onOpenChange={(isOpen) => !isOpen && setTrustReviewItem(null)}
				item={trustReviewItem}
				mode="review"
			/>
		</>
	);
}

// ─── Rows ────────────────────────────────────────────────────────────────────

const Installed = () => <span className="text-xs text-muted-foreground">Installed</span>;

/** The words open it; what can be done about it sits beside them. */
function ListRow({
	id,
	kind,
	name,
	detail,
	from,
	selected,
	busy,
	onSelect,
	state,
}: {
	id: string;
	kind: string;
	name: string;
	detail: string | null;
	from: string;
	selected: boolean;
	busy: boolean;
	onSelect: () => void;
	state: ReactNode;
}) {
	return (
		<li
			data-id={id}
			aria-busy={busy || undefined}
			className={cn(
				'flex items-center gap-3 border-b border-border-soft pr-6 has-[[data-row]:hover]:bg-[var(--bg-raised)]',
				selected && 'bg-[var(--bg-raised)]'
			)}
		>
			<button
				type="button"
				data-row={id}
				aria-current={selected ? 'true' : undefined}
				onClick={onSelect}
				onKeyDown={(e) => {
					if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
					const all = [
						...(e.currentTarget
							.closest('[data-ngwa-rows]')
							?.querySelectorAll<HTMLElement>('[data-row]') ?? []),
					];
					const next = all[all.indexOf(e.currentTarget) + (e.key === 'ArrowDown' ? 1 : -1)];
					if (!next) return;
					e.preventDefault();
					next.focus();
				}}
				className="flex min-w-0 flex-1 items-center gap-3.5 py-2.5 pl-6 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
			>
				<span aria-hidden className="flex-none text-muted-foreground">
					{kindIcon(kind as NgwaKind)}
				</span>
				<span className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="truncate text-sm font-medium">{name}</span>
					<span className="truncate text-[13px] text-muted-foreground">
						{detail || 'It doesn’t say what it does.'}
					</span>
				</span>
				<span className="hidden w-32 flex-none truncate text-[13px] text-muted-foreground @min-[38rem]/ngwa:block">
					{from}
				</span>
			</button>
			<div className="flex flex-none items-center justify-end gap-2 @min-[38rem]/ngwa:min-w-24">
				{state}
			</div>
		</li>
	);
}

function StoreRow({
	entry,
	selected,
	onSelect,
	onUpdate,
	busy,
	onRetry,
	disabledReason,
	routeCaps,
	vault,
}: {
	entry: NgwaStoreEntry;
	selected: boolean;
	onSelect: () => void;
	onUpdate?: (entry: NgwaStoreEntry) => void;
	busy: boolean;
	onRetry?: () => void;
	disabledReason?: string;
	routeCaps: StoreRouteCaps;
	vault: readonly ClaudeStoreEntry[];
}) {
	// This row's own install or update: several at once each show on their row.
	const run = useInstallRun(entry.id);
	const { data: detail } = useStoreDetail(entry, undefined, false);
	const manifest = manifestOf(detail);
	const route = storeInstallRoute(entry, routeCaps, manifest, vault);
	const obaInstalled = route.via === 'oba' && route.row.installed !== null;
	return (
		<ListRow
			id={entry.id}
			kind={entry.kind}
			name={manifest?.name ?? storeName(entry)}
			detail={
				entry.broken
					? 'It is on this computer but didn’t load'
					: entry.isUpdate
						? `${entry.version} to ${entry.latestVersion}`
						: entry.description
			}
			from={entry.trustFacet === 'unsigned' ? 'Ikenga, unsigned' : 'Ikenga'}
			selected={selected}
			busy={busy}
			onSelect={onSelect}
			state={
				run !== null && run.status !== 'done' ? (
					<InstallProgressRow
						run={run}
						compact
						onCancel={() => void cancelStoreInstall(entry.id)}
						onRetry={onRetry}
					/>
				) : entry.isUpdate ? (
					<PanelButton
						kind="outline"
						disabled={!onUpdate || busy}
						title={onUpdate ? undefined : (disabledReason ?? NOT_AVAILABLE_ON_SERVER_YET)}
						onClick={() => onUpdate?.(entry)}
					>
						{busy ? 'Updating…' : 'Update'}
					</PanelButton>
				) : entry.broken ? (
					<>
						<span className="text-xs text-[var(--danger-text)]" data-broken title={entry.broken}>
							Didn’t load
						</span>
						<PanelButton kind="outline" data-reinstall="" onClick={onSelect}>
							Reinstall
						</PanelButton>
					</>
				) : entry.installedItem || obaInstalled ? (
					<Installed />
				) : route.via === 'blocked' ? (
					<span className="text-xs text-muted-foreground" title={route.reason}>
						Not from here
					</span>
				) : null
			}
		/>
	);
}

// ─── Updates review ──────────────────────────────────────────────────────────

/** Nothing is updated until this list has been seen and confirmed. */
function UpdatesReviewDialog({
	open,
	entries,
	primitives,
	onCancel,
	onConfirm,
}: {
	open: boolean;
	entries: NgwaStoreEntry[];
	primitives: NgwaCatalogRow[];
	onCancel: () => void;
	onConfirm: () => void;
}) {
	const n = entries.length + primitives.length;
	return (
		<Dialog open={open} onOpenChange={(o) => !o && onCancel()}>
			{open && (
				<DialogContent
					data-updates-review
					showCloseButton={false}
					className="gap-0 overflow-hidden border-[var(--edge)] bg-[var(--bg-surface)] p-0"
				>
					<DialogHeader className="gap-3 px-5 pb-4 pt-5 text-left">
						<DialogTitle className="text-xl font-medium leading-tight [font-family:var(--font-display)]">
							Update {n} {n === 1 ? 'thing' : 'things'}?
						</DialogTitle>
						<DialogDescription asChild>
							<div className="flex flex-col gap-3 text-[13px]">
								<ul className="flex flex-col gap-1">
									{entries.map((e) => (
										<li key={e.id} className="flex justify-between gap-3">
											<span className="text-foreground">{storeName(e)}</span>
											<span>
												{e.version} to {e.latestVersion}
											</span>
										</li>
									))}
									{primitives.map((r) => (
										<li
											key={r.id}
											className="flex justify-between gap-3"
											data-primitive-update={r.name}
										>
											<span className="text-foreground">{r.name}</span>
											<span>
												{shortSha(r.installed?.version)} to{' '}
												{shortSha(catalogPin(r.entry)?.sha ?? null)}
											</span>
										</li>
									))}
								</ul>
								<p>Any that ask for something new wait until you have looked at them.</p>
							</div>
						</DialogDescription>
					</DialogHeader>
					<DialogFooter className="flex-row justify-end gap-2 border-t border-border-soft px-5 py-3">
						<PanelButton kind="outline" onClick={onCancel}>
							Cancel
						</PanelButton>
						<PanelButton kind="primary" onClick={onConfirm}>
							Update all {n}
						</PanelButton>
					</DialogFooter>
				</DialogContent>
			)}
		</Dialog>
	);
}
