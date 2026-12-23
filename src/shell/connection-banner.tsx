// The line under the title bar when this browser can't hear from the server:
// reconnecting, not reached for a while, offline, or its access changed. In the
// desktop app only the terminals that Ikenga keeps running in the background
// are reached this way, so there it speaks of those.
//
// It says only what is known. What ran on the server when the connection
// dropped is counted, never assumed to run still. A session that ended isn't
// said here: the sign-in page covers the window.

import { LoaderCircle, Minus, X } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';

import { PanelButton } from '@/components/ui/panel-button';
import { useOnline } from '@/lib/pwa/use-online';
import { isBrowserHost } from '@/lib/transport';
import {
	connectionStateStore,
	type RemoteConnectionInfo,
	RETRY_NOW_GAP_MS,
} from '@/lib/transport/connection-state';
import { clock } from '@/shell/people/when';

/** A drop shorter than this isn't worth a line that comes and goes. */
const QUIET_MS = 1_500;
/** After this long it is more than a hiccup. */
export const LONG_MS = 60_000;

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** "1 terminal and 2 agents were running.", from what is registered here. */
export function wasRunning(
	info: Pick<RemoteConnectionInfo, 'activeTerminals' | 'activeAgentTurns'>
): string {
	const parts: string[] = [];
	if (info.activeTerminals > 0) parts.push(plural(info.activeTerminals, 'terminal'));
	if (info.activeAgentTurns > 0) parts.push(plural(info.activeAgentTurns, 'agent'));
	if (parts.length === 0) return '';
	const one = info.activeTerminals + info.activeAgentTurns === 1;
	return `${parts.join(' and ')} ${one ? 'was' : 'were'} running.`;
}

function useNow(every: number, on: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!on) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), every);
		return () => clearInterval(timer);
	}, [every, on]);
	return now;
}

export function ConnectionBanner() {
	const [info, setInfo] = useState<RemoteConnectionInfo>(() => connectionStateStore.get());
	/** When the next try is due. */
	const [due, setDue] = useState(0);
	const [asked, setAsked] = useState(0);
	const inBrowser = isBrowserHost();
	const online = useOnline() || !inBrowser;
	const [offlineAt, setOfflineAt] = useState<number | null>(null);
	useEffect(
		() =>
			connectionStateStore.subscribe((next) => {
				setInfo(next);
				setDue(Date.now() + next.nextRetryDelayMs);
			}),
		[]
	);
	useEffect(() => {
		setOfflineAt(online ? null : Date.now());
		// Back on the network: no need to sit out the rest of the wait.
		if (online) connectionStateStore.retryNow();
	}, [online]);

	const down = info.state !== 'connected';
	const now = useNow(500, down);
	const host = window.location.hostname;
	const from = info.since ?? offlineAt;
	const screen = from === null ? '' : ` This screen is from ${clock(from)}.`;

	if (info.access?.kind === 'revoked') return null;
	if (!online) {
		return (
			<Line state="offline" mark={<Minus />} title="You’re offline.">
				Agents on {host} don’t need this device to keep working.{screen}
			</Line>
		);
	}
	if (info.access) {
		return (
			<Line state="access-changed" mark={<Spin />} title="Your access changed.">
				Reconnecting with what this device may do now.
			</Line>
		);
	}
	const gone = info.since === null ? 0 : now - info.since;
	if (!down || gone < QUIET_MS) return null;

	const left = Math.max(0, Math.ceil((due - now) / 1000));
	const trying = left === 0 || now - asked < RETRY_NOW_GAP_MS;
	const next =
		info.state === 'disconnected'
			? ''
			: trying
				? ' Trying again now.'
				: ` Trying again in ${left} s.`;
	const button = (
		<PanelButton
			kind="outline"
			aria-disabled={trying || undefined}
			onClick={() => {
				if (!trying && connectionStateStore.retryNow()) setAsked(Date.now());
			}}
		>
			{gone < LONG_MS ? 'Try now' : 'Try again'}
		</PanelButton>
	);
	if (gone < LONG_MS && info.state === 'reconnecting') {
		return (
			<Line
				state="reconnecting"
				mark={<Spin />}
				title={inBrowser ? 'Reconnecting.' : 'Reconnecting to your terminals.'}
				ticking={next}
				action={button}
			>
				{wasRunning(info)}
			</Line>
		);
	}
	return (
		<Line
			state="unreachable"
			mark={<X className="text-[var(--danger-mark)]" />}
			title={
				inBrowser
					? `Couldn’t reach ${host}.`
					: 'Couldn’t reach the part of Ikenga that keeps terminals running in the background.'
			}
			ticking={next}
			action={info.state === 'reconnecting' ? button : null}
		>
			{inBrowser
				? `It may be off or asleep.${screen}`
				: from !== null && `What your terminals show is from ${clock(from)}.`}
		</Line>
	);
}

const Spin = () => <LoaderCircle className="animate-spin motion-reduce:animate-none" />;

function Line({
	state,
	mark,
	title,
	ticking,
	action,
	children,
}: {
	state: string;
	mark: ReactNode;
	title: string;
	/** Changes every second: seen, and not read out each time. */
	ticking?: string;
	action?: ReactNode;
	children: ReactNode;
}) {
	return (
		<div
			data-testid="connection-banner"
			data-state={`connection-${state}`}
			className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-[var(--bg-raised)] px-4 py-1.5 text-[13px] text-foreground"
		>
			<span aria-hidden className="shrink-0 text-muted-foreground [&>svg]:h-3.5 [&>svg]:w-3.5">
				{mark}
			</span>
			<p className="m-0 min-w-0 flex-1 basis-48">
				<span role="status">
					<b className="font-semibold">{title}</b>{' '}
					<span className="text-muted-foreground">{children}</span>
				</span>
				{ticking && (
					<span aria-hidden className="text-muted-foreground">
						{ticking}
					</span>
				)}
			</p>
			{action}
		</div>
	);
}
