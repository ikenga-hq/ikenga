// Shared deep-link for /outbox/<view> shell routes → the com.ikenga.outbound
// pkg, mirroring /cron → agent-ops (cron.tsx). Forwards the focused pane to
// /pkg/com.ikenga.outbound/<view> (the registered sub-route if present, else the
// pkg root) and sets the pkg-menu active feature so an already-mounted iframe
// swaps views without a remount. Until then, or when it can't, it says which:
// still looking, couldn't read the package's status, not installed, turned off,
// or installed and not running. Since the outbox redesign (plans/outbox-redesign D-01) this covers
// /outbox/approvals too: the one triage inbox is the pkg's (route `/approvals`,
// view token `v:approvals`), and the shell keeps only the entry points.

import { useQuery } from '@tanstack/react-query';
import { Send } from 'lucide-react';
import { type ReactNode, useEffect } from 'react';
import { PACKAGES_OPERATOR_REASON } from '@/lib/desktop-only';
import { usePaneStore } from '@/lib/panes/pane-store';
import { usePkgMenuStore } from '@/lib/pkg/pkg-menu-store';
import { useOnline } from '@/lib/pwa/use-online';
import { isRemoteWebSession, type PkgKernelStatus, pkgKernelStatus } from '@/lib/tauri-cmd';
import { honestRpcError } from '@/lib/transport/unavailable';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { Notice, Offline, Reading } from '@/shell/work-lists/list';

const OUTBOUND_PKG_ID = 'com.ikenga.outbound';

/** The shell's entry route for the Outbox queue (rail, status bar, ⌘K, menu,
 *  `pa-action-paused`): it deep-links into the outbound pkg's `/approvals`. */
export const OUTBOX_APPROVALS_ROUTE = '/outbox/approvals';

/** Is `path` a route of the outbound pkg (`/pkg/com.ikenga.outbound`, `…/<sub>`)? The
 *  rail's Outbox key is active there, and `pa-action-paused` does not yank a pane that is
 *  already in the pkg (the operator may be mid-edit; the pkg's own list picks the batch up). */
export function isOutboundPkgPath(path: string | null | undefined): boolean {
	const root = `/pkg/${OUTBOUND_PKG_ID}`;
	return !!path && (path === root || path.startsWith(`${root}/`) || path.startsWith(`${root}?`));
}

type Standing = 'ready' | 'missing' | 'off' | 'not-running';

/** Where the package stands, from the kernel's own answer. */
export function outboxStanding(status: PkgKernelStatus): { is: Standing; paths: string[] } {
	const reg = status.registries.ui_routes as
		| { entries?: { pkg_id: string; path: string }[] }
		| undefined;
	const paths = (reg?.entries ?? []).filter((e) => e.pkg_id === OUTBOUND_PKG_ID).map((e) => e.path);
	if (paths.length > 0) return { is: 'ready', paths };
	const pkg = status.installed.find((p) => p.id === OUTBOUND_PKG_ID);
	return { is: !pkg ? 'missing' : pkg.enabled ? 'not-running' : 'off', paths };
}

export function OutboundDeepLink({ view, title }: { view: string; title: string }) {
	const navigateFocused = usePaneStore((s) => s.navigateFocused);
	const online = useOnline();
	const remote = isRemoteWebSession();
	const query = useQuery({
		queryKey: ['pkg-kernel-status'] as const,
		queryFn: pkgKernelStatus,
		retry: false,
		// An answer from before may be about a package that has come or gone.
		refetchOnMount: 'always',
	});
	const standing = query.data ? outboxStanding(query.data) : null;
	const target =
		standing?.is === 'ready'
			? `/pkg/${OUTBOUND_PKG_ID}${standing.paths.includes(`/${view}`) ? `/${view}` : '/'}`
			: null;

	useEffect(() => {
		if (!target) return;
		usePkgMenuStore.getState().setActiveFeature(OUTBOUND_PKG_ID, `v:${view}`);
		navigateFocused(target);
	}, [target, navigateFocused, view]);

	const inNgwa = (path: string, label: string) => (
		<PanelButton kind="outline" onClick={() => navigateFocused(path)}>
			{label}
		</PanelButton>
	);
	let body: ReactNode;
	if (remote && !online && !target) {
		body = <Offline>The Outbox opens when you’re back.</Offline>;
	} else if (query.isError && !query.isFetching) {
		body = (
			<Notice
				tone="danger"
				title="Couldn’t read whether the Outbox is installed"
				actions={
					<PanelButton kind="outline" onClick={() => void query.refetch()}>
						Try again
					</PanelButton>
				}
			>
				Your drafts aren’t affected. {honestRpcError(query.error)}
			</Notice>
		);
	} else if (!standing || target || query.isFetching) {
		body = <Reading what="the Outbox" />;
	} else if (standing.is === 'missing') {
		body = (
			<Notice
				tone="plain"
				icon={Send}
				title={remote ? 'The Outbox isn’t installed on this server' : 'The Outbox isn’t installed'}
				actions={remote ? undefined : inNgwa('/ngwa/store', 'Get it from Ngwa')}
			>
				{remote
					? `${PACKAGES_OPERATOR_REASON}.`
					: 'It is a package. Drafts your agents write, and what was sent, show up in it.'}
			</Notice>
		);
	} else {
		body = (
			<Notice
				tone="plain"
				icon={Send}
				title={
					standing.is === 'off'
						? 'The Outbox is turned off'
						: 'The Outbox is installed, but it isn’t running'
				}
				actions={remote ? undefined : inNgwa('/ngwa/installed', 'Open Ngwa')}
			>
				{standing.is === 'off'
					? 'Turn it on in Ngwa to see your drafts.'
					: 'Ngwa says what it is waiting for.'}
			</Notice>
		);
	}

	return (
		<div data-testid="outbox-page" className="h-full overflow-y-auto bg-background">
			<div className="mx-auto flex w-full max-w-[960px] flex-col gap-6 px-6 py-7">
				<header className="flex flex-col gap-1.5">
					<h1 className="text-[28px] font-medium leading-[1.15] text-foreground [font-family:var(--font-display)]">
						{title}
					</h1>
					<p className="text-[13px] text-muted-foreground">
						Drafts your agents wrote. Nothing goes out until you send it.
					</p>
				</header>
				{body}
			</div>
		</div>
	);
}
