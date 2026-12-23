// Index handler for the bare `/pkg/$pkgId` URL. Mounts the manifest's
// canonical landing route (path: "/" or first declared route) so users
// don't see "not found" when they navigate to a pkg's root URL via
// settings, the activity bar, or a deep link without a sub-path.
//
// The splat sibling at `./$.tsx` handles all `/pkg/$pkgId/<sub-path>`
// URLs. Both are rendered inside the layout in `./route.tsx`.

import { createFileRoute } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import { ActionBar } from '@/components/pkg/actions/action-bar';
import { PkgIframeHost } from '@/components/pkg/pkg-iframe-host';
import { PkgWebviewRoute } from '@/components/pkg/pkg-webview-route';
import { listSkillActions, pkgKernelStatus } from '@/lib/tauri-cmd';
import { usePaneScope } from '@/shell/panes/views/route-view';

export const Route = createFileRoute('/pkg/$pkgId/')({
	component: PkgRouteIndex,
});

interface UiRouteEntry {
	pkg_id: string;
	virtual_path: string;
	path: string;
	kind: string;
	source: string;
}

type State =
	| { kind: 'loading' }
	| { kind: 'iframe'; entry: UiRouteEntry }
	| { kind: 'webview'; entry: UiRouteEntry }
	| { kind: 'unmountable'; entry: UiRouteEntry }
	// WP-13: a `kind: skill` pkg has no UI route but contributes actions.
	// We render its action buttons as the pkg's landing surface.
	| { kind: 'skill_actions' }
	| { kind: 'not_found' };

function PkgRouteIndex() {
	const { pkgId } = Route.useParams() as { pkgId: string };
	const paneScope = usePaneScope();
	const [state, setState] = useState<State>({ kind: 'loading' });

	useEffect(() => {
		let cancelled = false;
		(async () => {
			try {
				const status = await pkgKernelStatus();
				const reg = (status.registries.ui_routes ?? {}) as { entries?: UiRouteEntry[] };
				const entries = reg.entries ?? [];
				// Resolution order: manifest's literal "/" route → empty/index
				// alias → first declared route for this pkg. The third fallback
				// matters because most pkgs (finance, gtm, exec, …) declare
				// sub-paths only and would otherwise 404 on bare URL nav.
				const entry =
					entries.find((e) => e.pkg_id === pkgId && e.path === '/') ??
					entries.find((e) => e.pkg_id === pkgId && (e.path === '' || e.path === 'index')) ??
					entries.find((e) => e.pkg_id === pkgId);
				if (cancelled) return;
				if (!entry) {
					// No UI route. A `kind: skill` pkg (e.g. skill-pa) legitimately
					// declares none — surface its action buttons instead of a 404.
					// (WP-13 dispatch-only lighthouse.)
					try {
						const actions = await listSkillActions(pkgId);
						if (cancelled) return;
						setState(actions.length > 0 ? { kind: 'skill_actions' } : { kind: 'not_found' });
					} catch {
						if (!cancelled) setState({ kind: 'not_found' });
					}
					return;
				}
				setState(
					entry.kind === 'iframe' || entry.kind === 'webview'
						? { kind: entry.kind, entry }
						: { kind: 'unmountable', entry }
				);
			} catch (e) {
				// eslint-disable-next-line no-console
				console.error('[pkg-route-index] resolve failed', e);
				if (!cancelled) setState({ kind: 'not_found' });
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [pkgId]);

	if (state.kind === 'loading') {
		return <div className="p-6 text-sm opacity-60">Resolving package route…</div>;
	}
	if (state.kind === 'not_found') {
		return (
			<div className="p-6 text-sm">
				<div className="font-semibold mb-1">No such package route</div>
				<div className="opacity-70">
					<code>pkg://{pkgId}</code> is not installed, or declares no UI routes. Open the package
					manager to install or inspect.
				</div>
			</div>
		);
	}
	if (state.kind === 'unmountable') {
		return (
			<div className="p-6 text-sm">
				<div className="font-semibold mb-1">Package route is not mountable</div>
				<div className="opacity-70">
					<code>{state.entry.virtual_path}</code> declares
					<code> kind: "{state.entry.kind}"</code>. Only <code>kind: "iframe"</code> and{' '}
					<code>kind: "webview"</code> are supported for installable packages.
				</div>
			</div>
		);
	}
	if (state.kind === 'webview') {
		return <PkgWebviewRoute entry={state.entry} paneId={paneScope ?? `${pkgId}:/`} />;
	}
	if (state.kind === 'skill_actions') {
		// WP-13: a skill pkg's landing surface is its action toolbar. Later WPs
		// flesh this out (full action gallery, inputs forms, run history); for
		// now it's the dispatch-only lighthouse — confirm-mode actions no-op,
		// other modes render as disabled placeholders.
		return (
			<div className="flex flex-col gap-4 p-6">
				<div>
					<div className="mb-1 font-semibold">Actions</div>
					<div className="text-sm opacity-70">
						Run an action for <code>{pkgId}</code>. Confirm-mode actions are currently disabled.
					</div>
				</div>
				<ActionBar pkgId={pkgId} />
			</div>
		);
	}
	// WP-25: a pane whose pkg `requires` skills surfaces those skills' actions
	// as a bar above the iframe (same mount as the `$.tsx` splat sibling).
	// ActionBar renders null for pkgs that contribute no actions; `empty:hidden`
	// collapses the padded strip entirely in that case.
	return (
		<div className="flex h-full flex-col">
			<div className="shrink-0 border-b border-border/60 px-3 py-2 empty:hidden">
				<ActionBar pkgId={pkgId} />
			</div>
			<div className="min-h-0 flex-1">
				<PkgIframeHost pkgId={pkgId} source={state.entry.source} />
			</div>
		</div>
	);
}
