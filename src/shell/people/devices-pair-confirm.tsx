// A device typed the code: check four words and choose what it may do
// (G-ACCESS §3.5, §3.6). Full-window, over everything.
//
// Mounted once at the boot root beside `AppLockOverlay` (`boot/primary.tsx`).
// While at least one pairing session this window began is open, it polls
// `access_pair_pending` every 2 s; when a request reaches `awaiting_host`, the
// confirm mounts. The pair sheet reads the same poll for its burned codes, and
// closes without cancelling when it hands its code over, so no modal dialog
// sits over this.
//
// Deny cancels the code and leaves no device; pairing issues the credential.
// The server records both. Full control is never offered here (P-9).

import { CheckCircle2, XCircle } from 'lucide-react';
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';

import { FloatingToastChip } from '@/components/ui/floating-toast-chip';
import {
	accessPairDecide,
	accessPairPending,
	type DeviceView,
	type PairRequest,
	type PairTicket,
	parseAccessError,
} from '@/lib/access/client';
import { TIER_WORDS } from '@/lib/access/words';
import { usePaneStore } from '@/lib/panes/pane-store';
import { PanelButton } from '@/components/ui/panel-button';

import { DEFAULT_PAIR_TIER, PAIR_TIERS, type PairTier } from './devices-model';
import { D05_FOCUS } from './focus';
import { FIELD_ERROR, Note, notDone, RadioCards } from './parts';
import { ago } from './when';

const POLL_MS = 2000;

interface PairWatchState {
	/** Open tickets this window began, by pairing id → expiry (ms). */
	watching: Record<string, number>;
	/** The latest `access_pair_pending` answer. */
	pending: PairRequest[];
	/** Bumped when a device is paired, so the table refreshes. */
	revision: number;
	lastPaired: DeviceView | null;
	/** What came of the last decision, or null. */
	notice: { tone: 'ok' | 'denied'; text: string } | null;
	watch: (t: PairTicket) => void;
	unwatch: (pairingId: string) => void;
	setPending: (rows: PairRequest[]) => void;
	paired: (pairingId: string, device: DeviceView | null) => void;
	setNotice: (notice: PairWatchState['notice']) => void;
}

export const usePairWatch = create<PairWatchState>((set) => ({
	watching: {},
	pending: [],
	revision: 0,
	lastPaired: null,
	notice: null,
	setNotice: (notice) => set({ notice }),
	watch: (t) => set((s) => ({ watching: { ...s.watching, [t.pairingId]: t.expiresAt } })),
	unwatch: (id) =>
		set((s) => {
			const { [id]: _gone, ...rest } = s.watching;
			return { watching: rest, pending: s.pending.filter((p) => p.pairingId !== id) };
		}),
	setPending: (rows) => set({ pending: rows }),
	paired: (id, device) =>
		set((s) => {
			const { [id]: _gone, ...rest } = s.watching;
			return {
				watching: rest,
				pending: s.pending.filter((p) => p.pairingId !== id),
				revision: s.revision + 1,
				lastPaired: device,
			};
		}),
}));

/** Poll while anything this window began is still open (§3.6). */
function usePendingPoll() {
	const watching = usePairWatch((s) => s.watching);
	const setPending = usePairWatch((s) => s.setPending);
	const open = Object.values(watching).some((exp) => exp > Date.now());
	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		const tick = async () => {
			try {
				const rows = await accessPairPending();
				if (!cancelled) setPending(rows);
			} catch {
				// A daemon that idled out or restarted: the next tick retries;
				// the sheet shows the code's own expiry meanwhile.
			}
		};
		void tick();
		const t = setInterval(() => void tick(), POLL_MS);
		return () => {
			cancelled = true;
			clearInterval(t);
		};
	}, [open, setPending]);
}

/** Mount once at the root of the primary window. */
export function PairConfirmOverlay() {
	usePendingPoll();
	const pending = usePairWatch((s) => s.pending);
	const watching = usePairWatch((s) => s.watching);
	const notice = usePairWatch((s) => s.notice);
	const setNotice = usePairWatch((s) => s.setNotice);
	const request = pending.find((p) => p.state === 'awaiting_host' && watching[p.pairingId]);
	if (typeof document === 'undefined') return null;
	return (
		<>
			{request &&
				createPortal(<PairConfirm key={request.pairingId} request={request} />, document.body)}
			{notice && (
				<div data-pair-toast={notice.tone}>
					<FloatingToastChip
						variant={notice.tone === 'ok' ? 'notice' : 'info'}
						anchor="viewport-bottom-right"
						icon={notice.tone === 'ok' ? <CheckCircle2 /> : <XCircle />}
						label={notice.text}
						ttlMs={10_000}
						className="text-[13px]"
						action={
							notice.tone === 'ok'
								? {
										label: 'Change',
										onClick: () => {
											setNotice(null);
											usePaneStore.getState().navigateFocused('/settings/devices?show=devices');
										},
									}
								: undefined
						}
						onDismiss={() => setNotice(null)}
					/>
				</div>
			)}
		</>
	);
}

export function PairConfirm({
	request,
	now: nowProp,
}: {
	request: PairRequest;
	/** Fixed clock for tests. */
	now?: number;
}) {
	const [tier, setTier] = useState<PairTier>(DEFAULT_PAIR_TIER);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [now, setNow] = useState(() => nowProp ?? Date.now());
	const paired = usePairWatch((s) => s.paired);
	const unwatch = usePairWatch((s) => s.unwatch);
	const setNotice = usePairWatch((s) => s.setNotice);
	const panel = useRef<HTMLDivElement>(null);
	const ids = { title: useId(), about: useId(), words: useId() };

	// Take focus on mount (a security decision; nothing behind it should
	// keep the keyboard). The panel, not a button, so a stray Enter decides
	// nothing. The pair sheet is still closing when this mounts, and while it
	// is open its focus scope pulls focus back into itself; so keep claiming
	// for a few frames until focus holds here (WP-74b review R1).
	useEffect(() => {
		let raf = 0;
		let held = 0;
		const deadline = performance.now() + 1500;
		const claim = () => {
			const el = panel.current;
			if (!el) return;
			if (el.contains(document.activeElement)) held++;
			else {
				held = 0;
				el.focus();
			}
			if (held < 3 && performance.now() < deadline) raf = requestAnimationFrame(claim);
		};
		claim();
		return () => cancelAnimationFrame(raf);
	}, []);

	// Modal: Tab and Shift+Tab cycle inside the confirm, never into the frame.
	const trapTab = (e: KeyboardEvent<HTMLDivElement>) => {
		if (e.key !== 'Tab' || !panel.current) return;
		// Of a radio group only the chosen one takes Tab.
		const items = Array.from(
			panel.current.querySelectorAll<HTMLElement>(
				'button:not(:disabled), [href], input, [tabindex]'
			)
		).filter(
			(el) =>
				el.tabIndex >= 0 && !(el instanceof HTMLInputElement && el.type === 'radio' && !el.checked)
		);
		if (items.length === 0) return;
		const first = items[0];
		const last = items[items.length - 1];
		const active = document.activeElement;
		if (e.shiftKey && (active === first || active === panel.current)) {
			e.preventDefault();
			last.focus();
		} else if (!e.shiftKey && active === last) {
			e.preventDefault();
			first.focus();
		}
	};

	useEffect(() => {
		if (nowProp !== undefined) return;
		const t = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(t);
	}, [nowProp]);

	const decide = async (decision: 'allow' | 'deny') => {
		setBusy(true);
		setError(null);
		try {
			const res = await accessPairDecide(
				request.pairingId,
				decision,
				decision === 'allow' ? tier : undefined
			);
			if (decision === 'allow') {
				paired(request.pairingId, res.device ?? null);
				setNotice({
					tone: 'ok',
					text: `${res.device?.name ?? request.deviceName} is paired. It may ${TIER_WORDS[tier].may}.`,
				});
			} else {
				unwatch(request.pairingId);
				setNotice({ tone: 'denied', text: 'Denied. The code no longer works.' });
			}
		} catch (e) {
			const failed = parseAccessError(e);
			if (failed.code === 'expired' || failed.code === 'gone' || failed.code === 'not_found') {
				// This leaves with the request, so the news goes where it stays.
				unwatch(request.pairingId);
				setNotice({ tone: 'denied', text: 'That request is over. Nothing was paired.' });
			} else {
				setError(
					notDone(decision === 'allow' ? 'Nothing was paired.' : 'It wasn’t denied yet.', failed)
				);
			}
		} finally {
			setBusy(false);
		}
	};

	return (
		<div
			data-state="pair-confirm"
			className={`${D05_FOCUS} pointer-events-auto fixed inset-0 z-[60] grid place-items-center overflow-y-auto bg-[var(--bg-base)] p-4 text-[13px] leading-relaxed`}
		>
			<div
				ref={panel}
				tabIndex={-1}
				role="dialog"
				aria-modal="true"
				aria-labelledby={ids.title}
				// The words and the code are what the person checks: read them out
				// with the dialog.
				aria-describedby={`${ids.words} ${ids.about}`}
				data-pair-panel
				onKeyDown={trapTab}
				className="w-full max-w-[460px] rounded-[var(--radius-lg)] border border-[var(--edge)] bg-[var(--bg-surface)] text-foreground shadow-2xl outline-none"
			>
				<div className="flex flex-col gap-4 px-5 pt-5 pb-4">
					<h2
						id={ids.title}
						className="m-0 text-xl font-semibold leading-tight"
						style={{ fontFamily: 'var(--font-display)' }}
					>
						Does the other device show these words?
					</h2>
					<ol
						id={ids.words}
						data-row="fingerprint"
						className="m-0 grid list-none grid-cols-2 gap-2 p-0"
					>
						{request.fingerprint.map((word, i) => (
							<li
								// biome-ignore lint/suspicious/noArrayIndexKey: four words in a fixed order; one may repeat
								key={i}
								className="rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-sunken)] px-3.5 py-2 font-mono text-xl text-foreground [overflow-wrap:anywhere]"
							>
								{word}{' '}
							</li>
						))}
					</ol>
					<p className="m-0">
						All four must match, in this order. This proves the request comes from the device in
						your hand.
					</p>
					<dl
						id={ids.about}
						className="m-0 grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1"
					>
						<dt className="text-muted-foreground">Device</dt>
						<dd className="m-0 text-right [overflow-wrap:anywhere]">{request.deviceName}</dd>
						<dt className="text-muted-foreground">Address</dt>
						<dd className="m-0 text-right font-mono text-xs">{request.remoteAddr}</dd>
						<dt className="text-muted-foreground">
							Typed <span className="font-mono text-xs">{request.code}</span>
						</dt>
						<dd className="m-0 text-right">{typedAgo(request.askedAt, now)}</dd>
					</dl>
					<RadioCards
						legend="It may"
						value={tier}
						onChange={setTier}
						disabled={busy}
						options={PAIR_TIERS.map((id) => ({ id, ...TIER_WORDS[id] }))}
					/>
					<p className="m-0 text-xs text-muted-foreground">
						Full control can only be given later, from the device list.
					</p>
					<Note tone="warn">
						Didn’t just type this code yourself, or a word differs? Deny. The device gets nothing
						and the code stops working.
					</Note>
					{error && (
						<p role="alert" className={FIELD_ERROR}>
							{error}
						</p>
					)}
				</div>
				<div className="flex flex-wrap justify-end gap-2 border-t border-border-soft px-5 py-3">
					<PanelButton kind="outline" disabled={busy} onClick={() => void decide('deny')}>
						Deny
					</PanelButton>
					<PanelButton kind="primary" disabled={busy} onClick={() => void decide('allow')}>
						They match, pair it
					</PanelButton>
				</div>
			</div>
		</div>
	);
}

function typedAgo(at: number, now: number): string {
	const s = Math.max(0, Math.round((now - at) / 1000));
	return s < 60 ? `${s} second${s === 1 ? '' : 's'} ago` : ago(at, now);
}
