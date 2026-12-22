// /ngwa/installed — what your agents can use, problems first.
//
// The sidebar writes the filters into the address (`view`, `kind`, `scope`,
// `search`); this reads them. The old packages page's `filter=` and the old
// Claude page's `surface=` still land where they meant to.

import { createFileRoute, redirect, useNavigate } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { z } from 'zod';
import { filterEquipment } from '@/lib/ngwa/equipment';
import { GROUPS, groupFromParam, viewFromParams } from '@/lib/ngwa/location';
import { selectPkgCount } from '@/lib/ngwa/pkg-count';
import { serverLimits } from '@/lib/ngwa/server-limits';
import { useEquipment } from '@/lib/ngwa/use-equipment';
import { useNgwaItemActions } from '@/lib/ngwa/use-ngwa-actions';
import { useShellStore } from '@/lib/shell/shell-store';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { NgwaDetailPane } from '@/shell/ngwa/ngwa-detail-pane';
import { groupRows, NgwaList } from '@/shell/ngwa/ngwa-list';
import { NgwaPage, Note, Waiting } from '@/shell/ngwa/ngwa-page';
import { sourceWord } from '@/shell/ngwa/ngwa-scope-ops';
import { NgwaServerLimits } from '@/shell/ngwa/ngwa-server-limits';
import { useProblemActions } from '@/shell/ngwa/use-problem-actions';
import '@/shell/ngwa/ngwa.css';

/** The router reads `search=12` as a number. */
const text = z.coerce.string().optional().catch(undefined);
const ngwaSearchSchema = z.object({
	view: text,
	kind: text,
	scope: text,
	search: text,
	pkg: text,
	filter: text,
	install: text,
	surface: text,
	sys: text,
});

const TITLE = {
	all: 'Installed',
	attention: 'Needs attention',
	updates: 'Updates',
	off: 'Turned off',
} as const;

function NgwaInstalledPage() {
	const params = Route.useSearch();
	const navigate = useNavigate();
	const eq = useEquipment();
	const { rows, items, storeCatalog, unreadableSources, isLoading, error } = eq;
	const { actionsFor, dialog, status } = useNgwaItemActions({
		items,
		storeCatalog,
		unreadableSources,
	});
	const fix = useProblemActions();
	const activeId = useShellStore((s) => s.activeProjectId);
	const projects = useShellStore((s) => s.projects);
	const nameOf = (id: string) => projects.find((p) => p.id === id)?.display_name || id;
	// Default is "no project": everything works everywhere there.
	const activeProject =
		activeId && activeId !== 'default' ? { id: activeId, name: nameOf(activeId) } : null;

	const view = viewFromParams(params.view, params.filter);
	const group = groupFromParam(params.kind);
	const scope = params.scope && params.scope !== 'all' ? params.scope : null;
	const search = params.search ?? params.pkg ?? '';
	const shown = useMemo(
		() => filterEquipment(rows, { view, group, scope, search }),
		[rows, view, group, scope, search]
	);

	const [picked, setPicked] = useState<string | null>(null);
	// The panel shows the first row until one is picked.
	const selected = shown.find((r) => r.key === picked) ?? groupRows(shown)[0]?.rows[0] ?? null;

	const limits = serverLimits(unreadableSources);
	const unread = unreadableSources.filter((s) => !s.unavailable);
	const pkgCount = selectPkgCount(items);
	const filters = [
		group && GROUPS.find((g) => g.id === group)?.label.toLowerCase(),
		scope && (scope === 'personal' ? 'in every project' : `only in ${nameOf(scope)}`),
		search && `matching “${search}”`,
	].filter(Boolean);
	const count = `${shown.length} ${shown.length === 1 ? 'item' : 'items'}`;
	const subtitle = !eq.known
		? null
		: filters.length > 0
			? `${count}, ${filters.join(', ')}`
			: view === 'all'
				? // The same number the status bar shows for packages.
					`${count} your agents can use. ${pkgCount} ${pkgCount === 1 ? 'is a package' : 'are packages'}.`
				: count;
	const result = fix.notice ?? status;

	return (
		<>
			<NgwaPage
				testId="ngwa-installed"
				title={TITLE[view]}
				subtitle={subtitle}
				actions={
					<>
						<PanelButton
							kind="quiet"
							onClick={() => void navigate({ to: '/ngwa/store', search: { addurl: 1 } })}
						>
							Add from URL
						</PanelButton>
						<PanelButton kind="outline" onClick={() => void navigate({ to: '/ngwa/create' })}>
							Create
						</PanelButton>
						<PanelButton kind="primary" onClick={() => void navigate({ to: '/ngwa/store' })}>
							Browse Store
						</PanelButton>
					</>
				}
				sideLabel="Selected item"
				side={
					selected && (
						<NgwaDetailPane
							row={selected}
							actionsFor={actionsFor}
							fix={fix}
							activeProject={activeProject}
							onOpen={(it, tab) =>
								void navigate({
									to: '/ngwa/item/$itemId',
									params: { itemId: it.id },
									search: { tab },
								})
							}
						/>
					)
				}
			>
				<div className="flex flex-col gap-3 px-6 pb-4 empty:hidden">
					<NgwaServerLimits limits={limits} />
					{unread.map((s) => (
						<Note
							key={s.source}
							tone="danger"
							data-unreadable={s.source}
							title={`Couldn’t read all of ${sourceWord(s.source)}`}
							actions={
								<PanelButton kind="outline" onClick={eq.refetch}>
									Try again
								</PanelButton>
							}
						>
							Things may be missing from this list. {s.error}
						</Note>
					))}
					{eq.known && eq.checkErrors.length > 0 && (
						<Note title="Some problems may not show">
							We couldn’t check {eq.checkErrors.join(' or ')}.
						</Note>
					)}
				</div>
				{isLoading ? (
					<Waiting>Looking for what is installed. The first time can take 2 minutes.</Waiting>
				) : error ? (
					<div className="px-6">
						<Note
							tone="danger"
							title="Couldn’t read what is installed"
							actions={
								<PanelButton kind="outline" onClick={eq.refetch}>
									Try again
								</PanelButton>
							}
						>
							{String(error.message ?? error)}
						</Note>
					</div>
				) : shown.length === 0 ? (
					<div className="flex flex-col items-start gap-3 px-6" data-iempty>
						<p className="text-sm font-semibold">
							{rows.length === 0
								? 'Nothing is installed yet'
								: view === 'attention' && filters.length === 0
									? 'Nothing needs attention'
									: view === 'updates' && filters.length === 0
										? 'Everything is up to date'
										: 'Nothing matches'}
						</p>
						{filters.length > 0 && (
							<PanelButton
								kind="outline"
								onClick={() =>
									void navigate({
										to: '/ngwa/installed',
										search: view === 'all' ? {} : { view },
									})
								}
							>
								Show all of them
							</PanelButton>
						)}
						{search && (
							<PanelButton
								kind="outline"
								onClick={() => void navigate({ to: '/ngwa/store', search: { search } })}
							>
								Look in the Store
							</PanelButton>
						)}
					</div>
				) : (
					<NgwaList
						rows={rows}
						view={view}
						group={group}
						scope={scope}
						search={search}
						selected={selected?.key ?? null}
						onSelect={(r) => setPicked(r.key)}
						actionsFor={actionsFor}
						status={result}
						onOpenItem={(it) =>
							void navigate({ to: '/ngwa/item/$itemId', params: { itemId: it.id } })
						}
					/>
				)}
			</NgwaPage>
			{dialog}
			{fix.dialogs}
		</>
	);
}

export const Route = createFileRoute('/ngwa/installed')({
	component: NgwaInstalledPage,
	validateSearch: ngwaSearchSchema,
	beforeLoad: ({ search }) => {
		const { surface, filter, ...rest } = search;
		if (surface === 'store' || filter === 'store') {
			throw redirect({ to: '/ngwa/store', search: rest });
		}
		if (surface === 'health') throw redirect({ to: '/ngwa/health' });
	},
});
