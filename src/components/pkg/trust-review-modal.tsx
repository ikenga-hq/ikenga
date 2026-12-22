// Trust-review modal (2026-05-15) — batch surface for pkgs whose declared
// capabilities + permissions changed across an upgrade. The kernel parks
// these pkgs out of the registry replay at boot; the user approves
// (re-register + start) or rejects (uninstall) per row.

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import { newlyAsked } from '@/lib/ngwa/permission-words';
import {
	pkgTrustApprove,
	pkgTrustListPending,
	pkgTrustReject,
	type PkgTrustReview,
} from '@/lib/tauri-cmd';
import { PermissionList } from '@/shell/ngwa/permission-list';

/** Exported for unit tests — pretty-prints normalized snapshot JSON. */
export function _formatJson(raw: string): string {
	try {
		return JSON.stringify(JSON.parse(raw), null, 2);
	} catch {
		return raw;
	}
}

const formatJson = _formatJson;

export interface TrustReviewModalProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Optional pre-loaded list so the banner can avoid a second fetch on open. */
	initialReviews?: PkgTrustReview[];
	/** Called after any successful Approve / Reject so the banner can refresh. */
	onChange?: () => void;
	/**
	 * Override the default Approve action (`pkgTrustApprove`, which assumes
	 * the pkg is already installed-but-parked at boot). Pass this for a row
	 * parked BEFORE install (the updater's pre-install capability diff,
	 * WP-41-F1) — approving there must install the pkg, not resume a
	 * registered row that doesn't exist yet.
	 */
	onApprove?: (pkgId: string) => Promise<void>;
	/** Override the default Reject action (`pkgTrustReject`, which uninstalls). */
	onReject?: (pkgId: string) => Promise<void>;
}

export function TrustReviewModal({
	open,
	onOpenChange,
	initialReviews,
	onChange,
	onApprove,
	onReject,
}: TrustReviewModalProps) {
	const [reviews, setReviews] = useState<PkgTrustReview[]>(initialReviews ?? []);
	const [pendingId, setPendingId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	// `onApprove` / `onReject` mean the caller owns the review list — rows
	// parked before install never reach `pkg_trust_list_pending` (that only
	// lists pkgs the KERNEL parked at boot), so there's nothing to refetch.
	const controlled = onApprove !== undefined || onReject !== undefined;

	// Stay in sync with a caller-supplied list across re-renders. This
	// component doesn't remount between opens for every caller (the updater
	// sheet keeps it mounted while its own `needsApproval` state changes),
	// so without this `reviews` would freeze at whatever `initialReviews`
	// looked like the first time the component happened to mount.
	useEffect(() => {
		if (initialReviews) setReviews(initialReviews);
	}, [initialReviews]);

	const refresh = useCallback(async () => {
		if (controlled) return;
		try {
			const next = await pkgTrustListPending();
			setReviews(next);
			if (next.length === 0) {
				onOpenChange(false);
			}
		} catch (e) {
			setError(String(e));
		}
	}, [onOpenChange, controlled]);

	useEffect(() => {
		if (open && !initialReviews) {
			void refresh();
		}
	}, [open, initialReviews, refresh]);

	const handleApprove = useCallback(
		async (pkgId: string) => {
			setPendingId(pkgId);
			setError(null);
			try {
				if (onApprove) {
					await onApprove(pkgId);
				} else {
					await pkgTrustApprove(pkgId);
				}
				onChange?.();
				await refresh();
			} catch (e) {
				setError(String(e));
			} finally {
				setPendingId(null);
			}
		},
		[onApprove, onChange, refresh]
	);

	const handleReject = useCallback(
		async (pkgId: string) => {
			setPendingId(pkgId);
			setError(null);
			try {
				if (onReject) {
					await onReject(pkgId);
				} else {
					await pkgTrustReject(pkgId);
				}
				onChange?.();
				await refresh();
			} catch (e) {
				setError(String(e));
			} finally {
				setPendingId(null);
			}
		},
		[onReject, onChange, refresh]
	);

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="flex max-h-[85vh] flex-col gap-0 overflow-hidden border-[var(--edge)] bg-[var(--bg-surface)] p-0 text-[13px] sm:max-w-[640px]">
				<DialogHeader className="flex-none gap-1.5 px-6 pb-4 pt-6 text-left">
					<DialogTitle className="text-2xl font-medium leading-tight [font-family:var(--font-display)]">
						{controlled
							? reviews.length === 1
								? 'This update asks for something new'
								: 'These updates ask for something new'
							: 'Something installed asks for more'}
					</DialogTitle>
					<DialogDescription className="text-[13px]">
						{controlled
							? 'Nothing is installed until you allow it. If you don’t, you stay on the version you have.'
							: 'They don’t run until you allow it. If you don’t, they are uninstalled.'}
					</DialogDescription>
				</DialogHeader>

				<div className="min-h-0 flex-1 overflow-y-auto px-6 pb-4">
					{error && (
						<p
							role="alert"
							className="mb-3 rounded-[var(--radius-sm)] border border-[var(--danger-mark)] bg-[var(--danger-wash)] px-3 py-2 [overflow-wrap:anywhere]"
						>
							Not done: {error}
						</p>
					)}
					{reviews.length === 0 ? (
						<p className="py-6 text-center text-muted-foreground">Nothing is waiting for you.</p>
					) : (
						<ul className="flex flex-col gap-4">
							{reviews.map((r) => (
								<ReviewRow
									key={r.pkg_id}
									review={r}
									controlled={controlled}
									busy={pendingId === r.pkg_id}
									onApprove={() => void handleApprove(r.pkg_id)}
									onReject={() => void handleReject(r.pkg_id)}
								/>
							))}
						</ul>
					)}
				</div>

				<DialogFooter className="flex-none flex-row justify-end border-t border-border-soft px-6 py-3.5">
					<Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
						Close
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** One package: only what is new, and the exact change on request. */
function ReviewRow({
	review: r,
	controlled,
	busy,
	onApprove,
	onReject,
}: {
	review: PkgTrustReview;
	controlled: boolean;
	busy: boolean;
	onApprove: () => void;
	onReject: () => void;
}) {
	const { lines, other, fewer } = newlyAsked(r.old_capabilities, r.new_capabilities);
	// What there are no words for is shown as it is, from the start.
	const [exact, setExact] = useState(other);
	const both: Array<[string, string]> = [
		['Allowed before', r.old_capabilities],
		['Asked for now', r.new_capabilities],
	];
	return (
		<li
			data-testid={`trust-review-row-${r.pkg_id}`}
			className="rounded-[var(--radius-lg)] border border-border px-4 py-3"
		>
			<p className="text-sm font-semibold [overflow-wrap:anywhere]">{r.pkg_id}</p>
			<p className="pb-1 text-xs text-muted-foreground">version {r.manifest_version}</p>
			{lines.length > 0 && <PermissionList lines={lines} fresh />}
			{other && (
				<p className="py-1.5 text-muted-foreground">
					It also changes how it works with Ikenga. Read the exact change before you allow it.
				</p>
			)}
			{lines.length === 0 && !other && (
				<p className="py-1.5 text-muted-foreground">
					It asks for nothing new.{fewer && ' It asks for less than before.'}
				</p>
			)}
			<div className="flex flex-wrap items-center justify-end gap-2 pt-2">
				<Button
					size="sm"
					variant="ghost"
					className="mr-auto"
					aria-expanded={exact}
					onClick={() => setExact((v) => !v)}
				>
					{exact ? 'Hide the exact change' : 'Show the exact change'}
				</Button>
				<Button
					size="sm"
					variant="outline"
					disabled={busy}
					onClick={onReject}
					data-testid={`trust-review-reject-${r.pkg_id}`}
				>
					{controlled ? 'Stay on this version' : 'Uninstall it'}
				</Button>
				<Button
					size="sm"
					disabled={busy}
					onClick={onApprove}
					data-testid={`trust-review-approve-${r.pkg_id}`}
				>
					{busy ? 'Working…' : controlled ? 'Allow and update' : 'Allow'}
				</Button>
			</div>
			{exact && (
				<div className="grid grid-cols-1 gap-2 pt-3 md:grid-cols-2">
					{both.map(([label, raw]) => (
						<div key={label} className="min-w-0">
							<p className="pb-1 text-xs text-muted-foreground">{label}</p>
							<pre className="max-h-64 overflow-auto rounded-[var(--radius-sm)] border border-border bg-[var(--bg-base)] p-2 text-xs">
								{formatJson(raw)}
							</pre>
						</div>
					))}
				</div>
			)}
		</li>
	);
}
