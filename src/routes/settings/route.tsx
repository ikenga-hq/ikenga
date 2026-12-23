import {
	createFileRoute,
	Outlet,
	redirect,
	useNavigate,
	useRouterState,
} from '@tanstack/react-router';
import { List } from 'lucide-react';
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { z } from 'zod';

import { Button } from '@/components/ui/button';
import { cn } from '@/components/ui/utils';
import { useShellStore } from '@/lib/shell/shell-store';
import { SettingsSectionProvider, useSettingsDocument } from '@/shell/settings/field';
import { SettingsSectionHeader } from '@/shell/settings/header';
import { markSetting } from '@/shell/settings/mark';
import {
	SettingsNav,
	type SettingsScopeId,
	type SettingsSectionId,
	settingsRoute,
	settingsSection,
} from '@/shell/settings/nav';
import {
	hitDomId,
	notHere,
	type SettingsSearchHit,
	SettingsSearchResults,
	searchSettings,
} from '@/shell/settings/search';

export const Route = createFileRoute('/settings')({
	/** `?show=<setting>` opens a page with that setting marked. A query, not a
	 *  hash: a pane keeps its address without the hash. */
	validateSearch: z.object({ show: z.string().optional().catch(undefined) }),
	beforeLoad: ({ location }) => {
		if (location.pathname === '/settings' || location.pathname === '/settings/') {
			throw redirect({ to: '/settings/appearance' });
		}
	},
	component: SettingsLayout,
});

function sectionIdFromPath(pathname: string): SettingsSectionId {
	const segment = pathname.replace(/^\/settings\/?/, '').split('/')[0];
	return settingsSection(segment).id;
}

function SettingsLayout() {
	const navigate = useNavigate();
	const [scope, setScope] = useState<SettingsScopeId>('personal');
	const [search, setSearch] = useState('');
	const [activeHit, setActiveHit] = useState(0);
	const [navOpen, setNavOpen] = useState(false);
	// Bumped by every jump, so the same setting can be marked twice.
	const [jump, setJump] = useState(0);
	const listId = useId();
	const pageRef = useRef<HTMLDivElement>(null);
	const activeProjectId = useShellStore((s) => s.activeProjectId);
	const projects = useShellStore((s) => s.projects);
	const activeRoot = projects.find((p) => p.id === activeProjectId)?.root_path ?? null;
	const projectId = scope === 'project' ? activeProjectId : null;
	const document = useSettingsDocument(scope, projectId);
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const show = useRouterState({
		select: (state) => {
			const value = (state.location.search as { show?: unknown }).show;
			return typeof value === 'string' ? value : undefined;
		},
	});
	const activeId = sectionIdFromPath(pathname);
	// One person's page is named after them, not after the list they are on.
	const onPerson = useRouterState({
		select: (state) =>
			state.location.pathname === '/settings/members' &&
			typeof (state.location.search as { person?: unknown }).person === 'string',
	});
	const overrides = useMemo(
		() => new Set(scope === 'project' ? (document.result?.overrides ?? []) : []),
		[scope, document.result]
	);
	const searchActive = search.trim().length > 0;
	const hits = useMemo(() => searchSettings(search), [search]);
	const projectRoot = scope === 'project' ? activeRoot : null;

	const context = useMemo(
		() => ({
			scope,
			setScope,
			projectId,
			projectRoot,
			projectAvailable: activeRoot !== null,
			result: document.result,
			overrides,
			isLoading: document.isLoading,
			refresh: document.refresh,
		}),
		[
			scope,
			projectId,
			projectRoot,
			activeRoot,
			document.result,
			overrides,
			document.isLoading,
			document.refresh,
		]
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `pathname` and `jump` are the signals to mark again
	useEffect(() => {
		if (!show || searchActive || !pageRef.current) return;
		return markSetting(pageRef.current, show);
	}, [show, pathname, jump, searchActive]);

	function goToSection(id: SettingsSectionId) {
		setSearch('');
		setNavOpen(false);
		void navigate({ to: settingsRoute(id) as '/settings' });
	}

	function goToHit(hit: SettingsSearchHit) {
		setSearch('');
		setNavOpen(false);
		setJump((n) => n + 1);
		void navigate({ to: hit.route as '/settings', search: { show: hit.anchor } });
	}

	function onSearchKeyDown(e: KeyboardEvent<HTMLInputElement>) {
		if (e.key === 'Escape' && search) {
			e.preventDefault();
			e.stopPropagation();
			setSearch('');
			return;
		}
		if (!searchActive || hits.length === 0) return;
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault();
			setActiveHit((i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length);
		} else if (e.key === 'Enter') {
			e.preventDefault();
			const hit = hits[activeHit];
			if (hit && !notHere(hit.only)) goToHit(hit);
		}
	}

	return (
		<SettingsSectionProvider value={context}>
			<div className="@container/settings h-full min-h-0">
				<div className="flex h-full min-h-0">
					<SettingsNav
						activeId={activeId}
						search={search}
						onSearchChange={(value) => {
							setSearch(value);
							setActiveHit(0);
						}}
						onSearchKeyDown={onSearchKeyDown}
						resultsId={searchActive ? listId : undefined}
						activeResultId={
							searchActive && hits.length > 0 ? hitDomId(listId, activeHit) : undefined
						}
						onSelect={goToSection}
						className={cn(
							navOpen
								? 'w-full border-r-0 @min-[48rem]/settings:w-[232px] @min-[48rem]/settings:border-r'
								: 'hidden @min-[48rem]/settings:flex'
						)}
					/>
					<div
						ref={pageRef}
						className={cn(
							'settings-page min-w-0 flex-1 flex-col bg-[var(--bg-base)]',
							navOpen && !searchActive ? 'hidden @min-[48rem]/settings:flex' : 'flex'
						)}
					>
						{!navOpen && (
							<div className="shrink-0 px-6 pt-3 @min-[48rem]/settings:hidden">
								<Button variant="outline" size="sm" onClick={() => setNavOpen(true)}>
									<List aria-hidden />
									All settings
								</Button>
							</div>
						)}
						{searchActive ? (
							<div className="min-h-0 flex-1 overflow-y-auto">
								<SettingsSearchResults
									query={search}
									hits={hits}
									active={activeHit}
									listId={listId}
									onHover={setActiveHit}
									onGo={goToHit}
								/>
							</div>
						) : activeId === 'actions' ? (
							// Brings its own header: its scope, file and menu follow its views.
							<div className="flex min-h-0 flex-1 flex-col">
								<Outlet />
							</div>
						) : (
							<div className="min-h-0 flex-1 overflow-y-auto">
								{!onPerson && <SettingsSectionHeader sectionId={activeId} />}
								<Outlet />
							</div>
						)}
					</div>
				</div>
			</div>
		</SettingsSectionProvider>
	);
}
