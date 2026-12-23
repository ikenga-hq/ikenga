// Between this window and a terminal that runs somewhere else: the connection is
// down, or this device may only look.

import { useQuery } from '@tanstack/react-query';
import { WifiOff } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { accessStatus, disabledReason } from '@/lib/access/client';
import { isRemoteWebSession } from '@/lib/transport';
import { connectionStateStore } from '@/lib/transport/connection-state';
import { retryPtySocket } from '@/lib/transport/pty-socket';
import { onDay } from '@/lib/work-lists/words';
import { Notice, SmallButton } from '@/shell/changes/bits';

/** Over the terminal while its connection is down. It is running all the while. */
export function LostConnection({ ptyId, name }: { ptyId: string; name: string }) {
	const down = useSyncExternalStore(connectionStateStore.subscribe, () =>
		connectionStateStore.down(ptyId)
	);
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!down) return;
		setNow(Date.now());
		const t = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(t);
	}, [down]);
	// It gave up: the pane says so itself (`terminal-over.tsx`).
	if (!down || down.nextAt === 0) return null;
	const left = Math.ceil((down.nextAt - now) / 1000);
	const where = isRemoteWebSession() ? window.location.hostname : null;
	return (
		<div data-state="terminal-disconnected" className="shrink-0 border-b border-border p-3">
			<Notice
				kind="plain"
				icon={WifiOff}
				title={where ? `Lost the connection to ${where}` : `Lost the connection to ${name}`}
				actions={<SmallButton onClick={() => retryPtySocket(ptyId)}>Try now</SmallButton>}
			>
				{name} keeps running{where ? ' there' : ''}. You can’t type until it is back. Lost{' '}
				{onDay(down.since, now)}.{' '}
				<span className="tabular-nums">
					{left > 0 ? `Trying again in ${left} s.` : 'Trying again…'}
				</span>
			</Notice>
		</div>
	);
}

/** At the foot of a terminal this device may not type into. */
export function ViewOnlyBar() {
	const remote = isRemoteWebSession();
	const { data } = useQuery({
		queryKey: ['access', 'status'],
		queryFn: accessStatus,
		enabled: remote,
		staleTime: 60_000,
		retry: false,
	});
	const why = remote && data ? disabledReason('pty_write', data) : null;
	if (!why) return null;
	return (
		<p
			role="status"
			data-state="terminal-view-only"
			className="m-0 shrink-0 border-t border-border bg-[var(--bg-surface)] px-3 py-2 text-[13px] text-muted-foreground"
		>
			You can watch this session, but not type in it. {why.replace(/\.?$/, '.')}
		</p>
	);
}
