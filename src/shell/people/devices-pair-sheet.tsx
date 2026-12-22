// "Pair a device": the code, its QR and address, then whatever goes wrong with
// it, in the same dialog (G-ACCESS §3.1–§3.3, §3.7).
//
// The QR encodes `<public base>/remote/pair#c=<code>` and is drawn here. With
// no reachable base (the server listens only to this computer) there is no QR;
// the code still works on a device that reaches the computer some other way.
//
// The confirm itself is `devices-pair-confirm.tsx`, full-window, driven by the
// same `access_pair_pending` poll this sheet reads for burned codes. When this
// sheet's request reaches `awaiting_host` the sheet hands over: it closes
// WITHOUT cancelling, so the modal dialog never sits over the confirm.

import { Link } from '@tanstack/react-router';
import qrcode from 'qrcode-generator';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Dialog, DialogContent } from '@/components/ui/dialog';
import { cn } from '@/components/ui/utils';
import {
	accessPairBegin,
	accessPairCancel,
	type PairTicket,
	parseAccessError,
} from '@/lib/access/client';
import { useNow } from '@/lib/use-now';
import { PanelButton } from '@/components/ui/panel-button';

import {
	type DevicesView,
	expiresIn,
	insecureCookieWarning,
	pairPublicBase,
	pausedUntil,
} from './devices-model';
import { usePairWatch } from './devices-pair-confirm';
import {
	DIALOG,
	DIALOG_BODY,
	DialogFoot,
	DialogHead,
	HINT,
	HowToReach,
	Note,
	whyFailed,
} from './parts';
import { clock } from './when';

/** What the sheet shows. */
export type PairSheetPhase =
	| { kind: 'loading' }
	| { kind: 'code'; ticket: PairTicket }
	| { kind: 'burned'; ticket: PairTicket }
	| { kind: 'paused'; ticket: PairTicket; retryAfterMs: number }
	| { kind: 'expired'; ticket: PairTicket }
	| { kind: 'error'; message: string; paused: boolean; until?: number | null };

export function pairSheetPhase(
	ticket: PairTicket | null,
	error: { message: string; paused: boolean; until?: number | null } | null,
	burnedIds: ReadonlySet<string>,
	now: number,
	/** Codes burned by the host-wide pause → ms until it lifts (§3.7). */
	pausedIds: ReadonlyMap<string, number> = new Map()
): PairSheetPhase {
	if (error) return { kind: 'error', ...error };
	if (!ticket) return { kind: 'loading' };
	const paused = pausedIds.get(ticket.pairingId);
	if (paused !== undefined) return { kind: 'paused', ticket, retryAfterMs: paused };
	if (burnedIds.has(ticket.pairingId)) return { kind: 'burned', ticket };
	if (now >= ticket.expiresAt) return { kind: 'expired', ticket };
	return { kind: 'code', ticket };
}

/** The QR as an SVG of dark cells (no HTML injection). */
export function QrCode({ payload, size = 148 }: { payload: string; size?: number }) {
	const cells = useMemo(() => {
		const qr = qrcode(0, 'M');
		qr.addData(payload);
		qr.make();
		const n = qr.getModuleCount();
		const dark: [number, number][] = [];
		for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) dark.push([r, c]);
		return { n, dark };
	}, [payload]);
	const pad = 2;
	const dim = cells.n + pad * 2;
	return (
		<svg
			role="img"
			aria-label="QR code for the pairing link"
			width={size}
			height={size}
			viewBox={`0 0 ${dim} ${dim}`}
			shapeRendering="crispEdges"
			className="rounded-md"
			style={{ background: '#fff' }}
		>
			{cells.dark.map(([r, c]) => (
				<rect key={`${r}-${c}`} x={c + pad} y={r + pad} width={1} height={1} fill="#000" />
			))}
		</svg>
	);
}

export function PairSheet({
	open,
	onOpenChange,
	view,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	view: DevicesView;
}) {
	const [ticket, setTicket] = useState<PairTicket | null>(null);
	const [error, setError] = useState<{
		message: string;
		paused: boolean;
		until?: number | null;
	} | null>(null);
	const now = useNow(1000);
	const watch = usePairWatch((s) => s.watch);
	const unwatch = usePairWatch((s) => s.unwatch);
	const pending = usePairWatch((s) => s.pending);
	const revision = usePairWatch((s) => s.revision);
	const lastPaired = usePairWatch((s) => s.lastPaired);
	const [openedAt] = useState(revision);
	/** The ticket handed to the confirm (never cancelled by closing). */
	const handedOff = useRef<string | null>(null);

	const begin = useCallback(async () => {
		setError(null);
		setTicket(null);
		handedOff.current = null;
		try {
			const t = await accessPairBegin(pairPublicBase(view));
			setTicket(t);
			watch(t);
		} catch (e) {
			const failed = parseAccessError(e);
			const paused = failed.code === 'throttled';
			setError({
				paused,
				until: paused ? pausedUntil(failed.message, Date.now()) : null,
				message: whyFailed(failed),
			});
		}
	}, [view, watch]);

	// A code per opening; the old one dies when the sheet closes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: once per opening, not per `begin` identity
	useEffect(() => {
		if (!open) return;
		void begin();
	}, [open]);

	// The device was paired from the confirm: close.
	useEffect(() => {
		if (open && revision !== openedAt && lastPaired) onOpenChange(false);
	}, [open, revision, openedAt, lastPaired, onOpenChange]);

	// The device confirmed: hand the request to the full-window confirm.
	// Close without cancelling or unwatching — the confirm reads the same
	// watch and poll, and decides the session (review B1).
	useEffect(() => {
		if (!open || !ticket) return;
		const waiting = pending.some(
			(p) => p.pairingId === ticket.pairingId && p.state === 'awaiting_host'
		);
		if (!waiting) return;
		handedOff.current = ticket.pairingId;
		setTicket(null);
		onOpenChange(false);
	}, [open, ticket, pending, onOpenChange]);

	// Closing kills an open code — never one already handed to the confirm.
	const close = (next: boolean) => {
		if (!next && ticket && handedOff.current !== ticket.pairingId) {
			unwatch(ticket.pairingId);
			void accessPairCancel(ticket.pairingId).catch(() => {});
			setTicket(null);
		}
		onOpenChange(next);
	};

	const burnedIds = useMemo(
		() => new Set(pending.filter((p) => p.state === 'burned').map((p) => p.pairingId)),
		[pending]
	);
	const pausedIds = useMemo(
		() =>
			new Map(
				pending
					.filter((p) => p.state === 'paused')
					.map((p) => [p.pairingId, p.retryAfterMs ?? 0] as const)
			),
		[pending]
	);
	const phase = pairSheetPhase(ticket, error, burnedIds, now, pausedIds);
	return (
		<Dialog open={open} onOpenChange={close}>
			<DialogContent
				data-state="pair"
				data-pair={phase.kind}
				// Belt and braces: a click on the confirm (portaled outside this
				// dialog) is never an "outside" dismiss, and the close doesn't pull
				// focus back from it.
				onInteractOutside={(e) => {
					const target = e.target as Element | null;
					if (target?.closest?.('[data-state="pair-confirm"]')) e.preventDefault();
				}}
				onCloseAutoFocus={(e) => {
					if (handedOff.current) e.preventDefault();
				}}
				className={DIALOG}
			>
				<DialogHead title="Pair a device">
					On the other device, scan this or open the address, then type the code.
				</DialogHead>
				<div className={DIALOG_BODY}>
					<PairBody phase={phase} now={now} />
				</div>
				<DialogFoot>
					<PanelButton kind="outline" onClick={() => close(false)}>
						Close
					</PanelButton>
					{phase.kind === 'error' && !phase.paused ? (
						<PanelButton kind="outline" onClick={() => void begin()}>
							Try again
						</PanelButton>
					) : (
						phase.kind !== 'loading' &&
						phase.kind !== 'paused' &&
						phase.kind !== 'error' && (
							<PanelButton kind="outline" onClick={() => void begin()}>
								New code
							</PanelButton>
						)
					)}
				</DialogFoot>
			</DialogContent>
		</Dialog>
	);
}

function PairBody({ phase, now }: { phase: PairSheetPhase; now: number }) {
	switch (phase.kind) {
		case 'loading':
			return (
				<p role="status" className="m-0 text-muted-foreground">
					Making a code…
				</p>
			);
		case 'expired':
			return (
				<Note tone="info" role="status" title="That code ran out">
					Codes work for 10 minutes. Nothing was paired.
				</Note>
			);
		case 'burned':
			return (
				<Note tone="warn" role="alert" title="Someone typed a wrong code">
					The old code was cancelled to be safe. If that was you, make a new one and try again.
				</Note>
			);
		case 'paused':
			return <Paused until={now + phase.retryAfterMs} />;
		case 'error':
			if (phase.paused) return <Paused until={phase.until ?? null} />;
			return (
				<Note tone="failed" data-pair-error="error" title="Couldn’t make a code">
					{phase.message}
				</Note>
			);
		case 'code':
			return <PairCode ticket={phase.ticket} now={now} />;
	}
}

function Paused({ until }: { until: number | null }) {
	return (
		<Note
			tone="warn"
			role="alert"
			data-pair-error="paused"
			title={until ? `Pairing is paused until ${clock(until)}` : 'Pairing is paused for a while'}
			action={
				<Link
					to="/settings/audit"
					search={{ kind: 'pairing' }}
					className="text-[13px] font-medium text-foreground underline underline-offset-2"
				>
					See the attempts
				</Link>
			}
		>
			There were too many wrong codes. If they weren’t yours, check who can reach this computer.
		</Note>
	);
}

function PairCode({ ticket, now }: { ticket: PairTicket; now: number }) {
	const insecure = insecureCookieWarning(ticket);
	// The scheme stays: typed without it, a browser tries https first.
	const address = ticket.pairUrl?.split('#')[0] ?? null;
	return (
		<>
			<div className="flex flex-wrap items-center gap-4">
				{ticket.qrPayload && <QrCode payload={ticket.qrPayload} />}
				<dl className="m-0 min-w-0 flex-1 basis-40">
					<dt className="text-xs text-muted-foreground">Code</dt>
					<dd
						data-pair-code=""
						className="m-0 whitespace-nowrap pb-2 font-mono text-[28px] leading-tight text-foreground"
					>
						{ticket.code}
					</dd>
					{address && (
						<>
							<dt className="text-xs text-muted-foreground">Address</dt>
							<dd className="m-0 font-mono text-xs text-foreground [overflow-wrap:anywhere]">
								{address}
							</dd>
						</>
					)}
				</dl>
			</div>
			<div className="flex flex-wrap justify-between gap-2">
				<span role="status" className="text-foreground">
					Waiting for a device
				</span>
				<span className="text-muted-foreground">
					Code works for {expiresIn(ticket.expiresAt, now)} more
				</span>
			</div>
			{!ticket.qrPayload && (
				<Note tone="info" data-qr="hidden" title="Other devices can’t reach this computer yet">
					It only accepts connections from itself. <HowToReach /> The code still works on a device
					that gets here another way.
				</Note>
			)}
			{insecure && (
				<Note
					tone="warn"
					data-pair-warning="insecure-cookie"
					title="A phone can’t stay signed in at this address"
				>
					{insecure}
				</Note>
			)}
			<p className={cn(HINT, 'text-[13px]')}>
				The code alone gives nothing. You confirm the device here first. Closing this cancels the
				code.
			</p>
		</>
	);
}
