// `/remote/pair` — the device side of pairing (G-ACCESS §3.12, §3.1–§3.8;
// D-05 `pair` seen from the phone). WP-74b.
//
// A code entry (prefilled from the QR link's `#c=` fragment, which never
// reaches the server), a progress state, the 4 fingerprint words with "Check
// these words match the computer", and the outcomes: allowed → `/remote`;
// denied, expired or burned → the matching message.
//
// Public: rendered before any credential exists. `boot/primary.tsx` mounts it
// standalone (no router, no RPC) when a browser opens `/remote/pair`; the
// route file mounts the same component for in-app navigation.

import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';

import { Field, hostName, OutsidePage, WideButton, Working } from '@/components/ui/outside-page';
import { PanelButton } from '@/components/ui/panel-button';
import type { Fingerprint } from '@/lib/access/fingerprint';
import { displayPairCode, normalizePairCode } from '@/lib/access/pair-code';
import { unreachable } from '@/lib/transport/t1-session';
import { waitWords } from '@/shell/people/app-lock-model';

import {
	codeFromHash,
	deviceNameFromUA,
	hostFromHash,
	type PairOutcome,
	runPairing,
} from './pair-flow';

type Phase =
	| { kind: 'entry'; error?: string; stopped?: boolean }
	| { kind: 'working' }
	| { kind: 'words'; words: Fingerprint }
	| { kind: 'done'; outcome: PairOutcome };

/** Copy for every way a pairing ends (§3.12). */
export function outcomeCopy(o: PairOutcome): { title: string; body: string } {
	const host = hostName();
	switch (o.kind) {
		case 'allowed':
			if (o.cookieUnconfirmed) {
				return {
					title: 'Paired, but not confirmed',
					body: `${host} let this browser in, but Ikenga couldn’t check that the browser kept its access (${o.cookieUnconfirmed}). You can open Ikenga anyway. If it asks you to pair again, the browser didn’t keep it.`,
				};
			}
			return { title: 'Paired', body: 'This browser can use Ikenga now.' };
		case 'cookie_rejected':
			return {
				title: 'This browser didn’t keep its access',
				body: `${host} let it in, but this address isn’t HTTPS, so the browser threw the access away. Use a Tailscale address or HTTPS, or start ikenga-server with --insecure-cookie. Then remove this browser on the computer and pair it again.`,
			};
		case 'auth_unavailable':
			return {
				title: 'Paired, but not confirmed yet',
				body: `${host} let this browser in, but can’t check access right now. Open Ikenga to try again. If that keeps failing, restart ikenga-server.`,
			};
		case 'denied':
			return {
				title: 'Someone chose Deny',
				body: 'This browser has no access. If that was a mistake, ask for a new code.',
			};
		case 'expired':
			return {
				title: 'The code ran out',
				body: 'A code works for 10 minutes. Ask for a new one.',
			};
		case 'burned':
			return {
				title: 'That code is used up',
				body: 'A code works once, for one device. Ask for a new one.',
			};
		case 'cancelled':
			return {
				title: 'The code was cancelled',
				body: 'Someone cancelled it on the computer, or made a new one. Ask for the new code.',
			};
		case 'throttled':
			return {
				title: 'Too many tries',
				body: `Wait ${waitWords(o.retryAfterMs)}, then try again.`,
			};
		case 'unreachable':
			return { title: `Couldn’t reach ${host}`, body: unreachable() };
		default:
			return {
				title: 'That code didn’t work',
				body: 'It may have been typed wrong, and a wrong try uses the code up. Ask for a new one.',
			};
	}
}

export function RemotePairPage({
	onPaired = () => window.location.assign('/remote'),
}: {
	onPaired?: () => void;
}) {
	const initial = useMemo(
		() => (typeof window === 'undefined' ? null : codeFromHash(window.location.hash)),
		[]
	);
	const pinnedStoreId = useMemo(
		() => (typeof window === 'undefined' ? null : hostFromHash(window.location.hash)),
		[]
	);
	const [code, setCode] = useState(initial ? displayPairCode(initial) : '');
	const [phase, setPhase] = useState<Phase>({ kind: 'entry' });
	const abort = useRef<AbortController | null>(null);
	/** The run that Cancel stopped. */
	const stopped = useRef<AbortController | null>(null);
	const device = useMemo(
		() => deviceNameFromUA(typeof navigator === 'undefined' ? '' : navigator.userAgent),
		[]
	);
	const host = hostName();

	useEffect(() => () => abort.current?.abort(), []);

	const start = async (e?: FormEvent) => {
		e?.preventDefault();
		if (phase.kind === 'working') return;
		const norm = normalizePairCode(code);
		if (!norm) {
			setPhase({ kind: 'entry', error: 'A code is 6 letters and numbers, like K7P-42Q.' });
			return;
		}
		abort.current?.abort();
		const ctl = new AbortController();
		abort.current = ctl;
		setPhase({ kind: 'working' });
		const outcome = await runPairing(norm, device, {
			signal: ctl.signal,
			onWords: (words) => setPhase({ kind: 'words', words }),
			// The QR's store id pins the host only for the code it came with.
			pinnedStoreId: initial && norm === initial ? pinnedStoreId : null,
		});
		if (ctl.signal.aborted) {
			// Allowed in the same moment as Cancel: it is paired, so say so.
			if (stopped.current === ctl && outcome.kind === 'allowed') {
				setPhase({ kind: 'done', outcome });
			}
			return;
		}
		setPhase({ kind: 'done', outcome });
		// An unconfirmed cookie waits on the warning until the user clicks
		// "Open Ikenga" (D-16, D-17: no auto-continue).
		if (outcome.kind === 'allowed' && !outcome.cookieUnconfirmed) onPaired();
	};

	const cancel = () => {
		stopped.current = abort.current;
		abort.current?.abort();
		setCode('');
		setPhase({ kind: 'entry', stopped: true });
	};

	const page = {
		state: 'remote-pair',
		'data-phase': phase.kind === 'done' ? phase.outcome.kind : phase.kind,
	} as const;

	if (phase.kind === 'words') {
		return (
			<OutsidePage
				{...page}
				title="Check these words"
				lede={`${host} is showing four words. They must match these before anyone chooses to pair there.`}
			>
				<div data-pair="awaiting_host" className="flex flex-col gap-4">
					<ul data-fingerprint className="m-0 grid list-none grid-cols-2 gap-2 p-0">
						{phase.words.map((word, i) => (
							<li
								// biome-ignore lint/suspicious/noArrayIndexKey: four words in a fixed order; two can be the same
								key={i}
								className="rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-sunken)] px-3 py-2 font-mono text-lg"
							>
								{word}
							</li>
						))}
					</ul>
					<Working>Waiting for someone to confirm on {host}</Working>
					<p className="m-0 text-muted-foreground">If the words differ, choose Deny there.</p>
					<div>
						<PanelButton kind="outline" onClick={cancel}>
							Cancel
						</PanelButton>
					</div>
				</div>
			</OutsidePage>
		);
	}

	if (phase.kind === 'done') {
		const { outcome } = phase;
		const { title, body } = outcomeCopy(outcome);
		const unconfirmed = outcome.kind === 'allowed' && !!outcome.cookieUnconfirmed;
		const open = outcome.kind === 'allowed' || outcome.kind === 'auth_unavailable';
		return (
			<OutsidePage
				{...page}
				title={title}
				lede={
					<p
						role={unconfirmed ? 'alert' : 'status'}
						data-pair-warning={unconfirmed ? 'cookie-unconfirmed' : undefined}
						className="m-0"
					>
						{body}
					</p>
				}
			>
				<div>
					<PanelButton
						kind="outline"
						onClick={() => {
							if (open) return onPaired();
							setCode('');
							setPhase({ kind: 'entry' });
						}}
					>
						{open ? 'Open Ikenga' : 'Type a new code'}
					</PanelButton>
				</div>
			</OutsidePage>
		);
	}

	const working = phase.kind === 'working';
	return (
		<OutsidePage
			{...page}
			title="Pair this browser"
			lede={
				phase.kind === 'entry' && phase.stopped ? (
					<p role="status" className="m-0">
						You stopped waiting. If {host} still shows the four words, choose Deny there: until
						then, someone could still let this browser in.
					</p>
				) : (
					`Type the code that ${host} shows under Pair a device. Someone has to confirm there before this browser gets in.`
				)
			}
		>
			<form onSubmit={start} aria-label="Pairing code" noValidate className="flex flex-col gap-4">
				<Field
					label="Code"
					hint={`It will be listed there as ${device.name}.`}
					value={code}
					onChange={(e) => setCode(e.target.value.toUpperCase())}
					autoCapitalize="characters"
					autoComplete="one-time-code"
					maxLength={9}
					readOnly={working}
					className="font-mono tracking-[0.2em]"
					problem={phase.kind === 'entry' ? phase.error : undefined}
				/>
				<div className="pt-1">
					<WideButton type="submit" kind="primary" aria-disabled={working || undefined}>
						{working ? 'Checking the code…' : 'Pair'}
					</WideButton>
				</div>
			</form>
		</OutsidePage>
	);
}
