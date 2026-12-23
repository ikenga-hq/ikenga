// Banner slot (WP-20 skeleton, filled by WP-09) — the ONE banner slot.
//
// Spec §6A.8: one banner at a time, priority violation > update > info
// (v4 P8: a deeper queue collapses into a `+N more` chip that cycles).
//
// Mount order before WP-09 (WP-20's verbatim extraction of workspace.tsx):
//   1. ConnectionBanner  2. UpdaterBanner  3. PkgAutoUpdater
//   4. ConnectorBanner   5. TrustReviewBanner
// (spec §3.14's "connection → trust review → updater → connector" was already
// stale against the code.) Every one of them stacked; all five could show.
//
// Priority order now (tier, then original mount order within a tier):
//   violation — ConnectionBanner (a blocking condition: the host is gone),
//               TrustReviewBanner (capability review — P10 folds trust into
//               violations), TerminalRestoreBanner (saved terminal list
//               unreadable; saving is paused until the user resumes it)
//   update    — UpdaterBanner (app binary), ServerUpdateBanner (the server,
//               browser admins only — WP-P9), PkgAutoUpdater (pkg progress /
//               failure / success strip)
//   info      — ConnectorBanner
//
// plans/pwa S1 adds two browser-only banners (both render nothing under
// Tauri): PwaUpdateBanner ("Reload to update") and InstalledTokenBanner (an
// installed app on a T0 link token, `info` tier). PwaUpdateBanner is NOT in
// this queue: a waiting update lost to any higher-priority notice and could sit
// unseen behind a `+N more` chip for days, so workspace.tsx mounts it above the
// title row, always visible until the page reloads. S4 adds PushOpenBanner (`info`): it consumes a
// notification tap and says when the ask was already answered elsewhere.
//
// The banner components are untouched — their own eligibility logic, dismiss
// / snooze persistence keys and updater wiring stay exactly as they were. Each
// is mounted in its own wrapper, always (so PkgAutoUpdater's background
// auto-update effect and every banner's polling keep running); a wrapper is
// "eligible" when its component rendered anything, and all but the chosen
// one are `hidden`. Eligibility is read from the DOM (a MutationObserver over
// the slot) because a banner's visibility is decided inside it, from state
// the slot cannot see without duplicating each banner's logic.

import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType } from 'react';
import { ConnectionBanner } from '@/shell/connection-banner';
import { ConnectorBanner } from '@/shell/connector-banner';
import { PkgAutoUpdater } from '@/shell/pkg-auto-updater';
import { ShareStrip } from '@/shell/people/share-session';
import { InstalledTokenBanner } from '@/shell/pwa/install-hint';
import { PushOpenBanner } from '@/shell/pwa/push-open';
import { TerminalRestoreBanner } from '@/shell/terminal-restore-banner';
import { TrustReviewBanner } from '@/shell/trust-review-banner';
// WP-41: moved into src/shell/updater/ (absorbed folder) — see that folder's
// update-sheet.tsx / status-bar-slot.tsx / post-restart-toast.tsx for the
// rest of the consolidated update-flow surface (mounted in workspace.tsx).
import { UpdaterBanner } from '@/shell/updater/updater-banner';
// WP-P9: the server's own update (browser admins / the T0 operator only).
import { ServerUpdateBanner } from '@/shell/updater/server-update-banner';

export type BannerTier = 'violation' | 'update' | 'info';

export interface BannerQueueEntry {
	id: string;
	tier: BannerTier;
	Component: ComponentType;
}

/** Priority order — first eligible wins. */
export const BANNER_QUEUE: BannerQueueEntry[] = [
	{ id: 'connection', tier: 'violation', Component: ConnectionBanner },
	{ id: 'trust-review', tier: 'violation', Component: TrustReviewBanner },
	{ id: 'terminal-restore', tier: 'violation', Component: TerminalRestoreBanner },
	{ id: 'updater', tier: 'update', Component: UpdaterBanner },
	{ id: 'server-update', tier: 'update', Component: ServerUpdateBanner },
	{ id: 'pkg-auto-updater', tier: 'update', Component: PkgAutoUpdater },
	{ id: 'connector', tier: 'info', Component: ConnectorBanner },
	{ id: 'pwa-token-session', tier: 'info', Component: InstalledTokenBanner },
	{ id: 'push-open', tier: 'info', Component: PushOpenBanner },
];

/** Mount order before WP-09, recorded for the PR (DoD T4). */
export const LEGACY_BANNER_MOUNT_ORDER = [
	'connection',
	'updater',
	'pkg-auto-updater',
	'connector',
	'trust-review',
] as const;

function sameList(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function BannerSlot() {
	const ref = useRef<HTMLDivElement | null>(null);
	const [eligible, setEligible] = useState<string[]>([]);
	const eligibleRef = useRef<string[]>([]);
	// Which eligible banner the `+N more` chip has cycled to (0 = top priority).
	const [offset, setOffset] = useState(0);

	const measure = useCallback(() => {
		const root = ref.current;
		if (!root) return;
		const ids = Array.from(root.querySelectorAll<HTMLElement>('[data-banner]'))
			.filter((el) => el.childNodes.length > 0)
			.map((el) => el.dataset.banner ?? '');
		if (sameList(eligibleRef.current, ids)) return;
		eligibleRef.current = ids;
		setEligible(ids);
		// The queue changed: snap back to the top-priority notice so a newly
		// raised violation is never left behind a cycled-to info banner.
		setOffset(0);
	}, []);

	// Before paint on every render, and whenever a banner re-renders itself.
	useLayoutEffect(() => {
		measure();
	});
	useLayoutEffect(() => {
		const root = ref.current;
		if (!root || typeof MutationObserver === 'undefined') return;
		const obs = new MutationObserver(() => measure());
		obs.observe(root, { childList: true, subtree: true });
		return () => obs.disconnect();
	}, [measure]);

	const shown = eligible.length > 0 ? eligible[offset % eligible.length] : null;
	const more = eligible.length - 1;

	return (
		<>
			{/* Whose project this is: not a notice, so it is in no queue. */}
			<ShareStrip />
			<div ref={ref} data-testid="banner-slot" className="flex flex-none items-stretch">
				<div data-banner-stack className="min-w-0 flex-1">
					{BANNER_QUEUE.map(({ id, tier, Component }) => (
						<div key={id} data-banner={id} data-banner-tier={tier} hidden={id !== shown}>
							<Component />
						</div>
					))}
				</div>
				{more > 0 && (
					<button
						type="button"
						onClick={() => setOffset((o) => (o + 1) % eligible.length)}
						aria-label={`${more} more notice${more === 1 ? '' : 's'} — show next`}
						className="flex-none border-b border-l border-border bg-[var(--bg-surface)] px-3 text-[length:var(--text-micro)] font-medium text-muted-foreground outline-none transition-colors duration-[var(--motion-fast)] ease-[var(--ease-calm)] motion-reduce:transition-none hover:bg-[var(--bg-raised)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
					>
						+{more} more
					</button>
				)}
			</div>
		</>
	);
}
