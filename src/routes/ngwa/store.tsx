// /ngwa/store — Ngwa Package Store (WP-15 / locked D-02, R57 addendum).
//
// Mounts NgwaStoreSurface with enriched registry catalog and updates banner,
// plus (R57) the signed primitive catalog's git / npx rows, Add from URL, and
// the pinned catalog auto-update sweep on mount (Q3).

import { useCallback, useMemo } from 'react';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { z } from 'zod';
import { installSourceBlock, pkgInstallUnavailableReason } from '@/lib/desktop-only';
import { registryNameMatches } from '@/lib/ngwa/broken-pkgs';
import { groupFromParam } from '@/lib/ngwa/location';
import { useNgwaSnapshot } from '@/lib/ngwa/use-ngwa-snapshot';
import { useStoreInstall } from '@/lib/ngwa/use-store-install';
import { type StoreFilter, useStoreRows } from '@/lib/ngwa/use-store-rows';
import { useUpdateApprovals } from '@/lib/ngwa/use-update-approvals';
import { useObaAutoUpdateOnMount } from '@/lib/queries/claude-config';
import { fetchPkgVersionForStore } from '@/lib/registry/client';
import { catalogPins } from '@/lib/registry/primitives';
import { useRegistryIndex } from '@/lib/registry/use-registry';
import { useShellStore } from '@/lib/shell/shell-store';
import { NgwaStoreSurface, type StoreDetailLoader } from '@/shell/ngwa/ngwa-store-surface';
import '@/shell/ngwa/ngwa.css';

/** The router reads `search=12` as a number. */
const text = z.coerce.string().optional().catch(undefined);
const searchSchema = z.object({
	kind: text,
	/** Where it comes from: `registry`, `git` or `npx`. */
	from: text,
	trust: text,
	search: text,
	/** `ngwa.add-from-url`: open the Add from URL sheet. */
	addurl: z.union([z.string(), z.number(), z.boolean()]).optional(),
	/** A pkg id (or registry name): open its sheet. "Reinstall" lands here so
	 *  the reinstall goes through the sheet's consent. */
	pkg: text,
	// Carried in by links to the old packages page; nothing reads them here.
	filter: text,
	install: text,
	surface: text,
	scope: text,
	sys: text,
});

function NgwaStorePage() {
	const { addurl, pkg, kind, from, trust, search } = Route.useSearch();
	const navigate = useNavigate();
	const { storeCatalog, isLoading, error, refetch } = useNgwaSnapshot();
	// The install sheet lazily reads the selected pkg's detail file, relative
	// to the verified index URL (same query the snapshot hook already holds).
	const index = useRegistryIndex();
	const indexUrl = index.data?.indexUrl;
	const loadDetail = useCallback<StoreDetailLoader>(
		(entry, signal) => {
			if (!indexUrl) throw new Error('Registry index not loaded');
			return fetchPkgVersionForStore(indexUrl, entry.registryEntry, entry.latestVersion, signal);
		},
		[indexUrl]
	);
	// Install / update through the shared signed-registry plan path, and (R57)
	// the vault path for git / npx primitives.
	const store = useStoreInstall();
	// An update held back for new permissions opens the updater's trust
	// review modal (mounted once, below); approve installs it.
	const approvals = useUpdateApprovals({ update: store.update });
	const activeProjectId = useShellStore((s) => s.activeProjectId);
	const activeProjectName = useShellStore((s) => {
		const p = s.projects.find((x) => x.id === s.activeProjectId);
		return p?.display_name || p?.id;
	});

	// R57 · the signed catalog. A verify failure is an error, never the seed.
	// On disk but failed to load → the row reads Reinstall.
	const { registry, primitives, catalogQuery, vault } = useStoreRows(storeCatalog);
	const catalogEntries = catalogQuery.data?.entries ?? [];
	const filter = useMemo<StoreFilter>(
		() => ({
			group: groupFromParam(kind),
			from: from === 'registry' || from === 'git' || from === 'npx' ? from : null,
			trust: trust === 'signed' || trust === 'unsigned' ? trust : null,
			search,
		}),
		[kind, from, trust, search]
	);
	const initialSelectedId = useMemo(
		() => (pkg ? (storeCatalog.find((e) => registryNameMatches(e.name, pkg))?.id ?? pkg) : null),
		[pkg, storeCatalog]
	);
	const catalogStatus = catalogQuery.isLoading
		? 'loading'
		: catalogQuery.error
			? 'error'
			: catalogQuery.data?.verified
				? 'verified'
				: 'seed';

	// Q3: one auto-update sweep per Store mount, once the catalog is read, with
	// its pins — a pinned catalog install moves only to its catalog pin.
	const pins = useMemo(() => catalogPins(catalogEntries), [catalogEntries]);
	useObaAutoUpdateOnMount(catalogQuery.isSuccess, pins);

	const ctx = { catalog: catalogEntries, vault: vault.entries };
	// Two kinds of thing live in the Store and a browser session treats them
	// differently. Registry PACKAGES need a pkg kernel the headless daemon does
	// not run, and the pkg set is the server operator's: leaving their handlers
	// off makes the surface disable Install / Update / Update all before the
	// click, with that reason, instead of letting a click end in a raw error.
	// Ọba PRIMITIVES (skills, agents, commands, hooks, MCP) are fetched from a
	// git URL / npx spec into the signed-in account's own vault, which the
	// daemon serves (WP-18b part c): their handlers stay on. A source the
	// server would refuse (a local path, a non-https URL) is stopped in the
	// Add-from-URL sheet with its own reason (`remoteSourceBlock`).
	// A registry SKILL or BUNDLE that the signed catalog also lists ("also:
	// npx") is the bridge between the two: with `onInstall` off, the surface
	// installs such a row through `onInstallPrimitive` (the catalog twin, at
	// the catalog's pin), and every other package row stays disabled, in the
	// list as well as the sheet (`lib/ngwa/store-install-route.ts`).
	const installReason = pkgInstallUnavailableReason();
	const installBlocked = installReason !== false;

	return (
		<>
			<NgwaStoreSurface
				filter={filter}
				indexError={index.error}
				indexCheckedAt={index.data ? index.dataUpdatedAt : null}
				onRecheckIndex={() => void index.refetch()}
				onCreate={() => void navigate({ to: '/ngwa/create' })}
				catalog={registry}
				disabledReason={installReason || undefined}
				isLoading={isLoading || (index.isLoading && storeCatalog.length === 0)}
				error={error}
				onRetry={refetch}
				loadDetail={indexUrl ? loadDetail : undefined}
				activeProjectName={activeProjectName}
				activeProjectId={activeProjectId}
				onInstall={installBlocked ? undefined : store.install}
				onUpdate={installBlocked ? undefined : store.update}
				onUpdateAll={installBlocked ? undefined : store.updateAll}
				updateApprovals={approvals}
				primitives={primitives}
				catalogEntries={catalogEntries}
				vault={vault.entries}
				catalogStatus={catalogStatus}
				catalogError={catalogQuery.error ? (catalogQuery.error as Error).message : null}
				onRecheckCatalog={() => void catalogQuery.refetch()}
				onInstallPrimitive={(row, scope, onStage) =>
					store.installPrimitive(row, scope, { ...ctx, onStage })
				}
				onUpdatePrimitive={store.updatePrimitive}
				onResolveSource={store.resolveSource}
				onInstallResolved={(resolved, scope, onStage) =>
					store.installResolved(resolved, scope, { ...ctx, onStage })
				}
				sourceBlock={installSourceBlock}
				onOpenInstalled={(name) =>
					void navigate({ to: '/ngwa/installed', search: { search: name } })
				}
				initialAddUrl={addurl !== undefined}
				// Keyed so a late-loading catalog (or a new ?pkg=) re-opens the sheet.
				key={initialSelectedId ?? undefined}
				initialSelectedId={initialSelectedId}
			/>
			{approvals.element}
		</>
	);
}

export const Route = createFileRoute('/ngwa/store')({
	component: NgwaStorePage,
	validateSearch: searchSchema,
});
