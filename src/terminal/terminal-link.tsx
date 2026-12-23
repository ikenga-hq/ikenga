// Between this window and a terminal that runs somewhere else: the connection is
// down, or this device may only look.

import { useQuery } from '@tanstack/react-query';
import { WifiOff } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { accessStatus, disabledReason } from '@/lib/access/client';
import { isRemoteWebSession } from '@/lib/transport';
import { connectionStateStore } from '@/lib/transport/connection-state';

/** As long as the line under the title bar waits (`connection-banner.tsx`): a
 *  shorter drop isn't worth something that comes and goes. */
const QUIET_MS = 1_500;

/** Over the terminal while its connection is down. The line under the title bar
 *  says when it is tried again and has the button; this only says what that
 *  means here. */
export function LostConnection({ ptyId, name }: { ptyId: string; name: string }) {
	const down = useSyncExternalStore(connectionStateStore.subscribe, () =>
		connectionStateStore.isDown(ptyId)
	);
	const [shown, setShown] = useState(false);
	useEffect(() => {
		setShown(false);
		if (!down) return;
		const t = setTimeout(() => setShown(true), QUIET_MS);
		return () => clearTimeout(t);
	}, [down]);
	if (!down || !shown) return null;
	return (
		<p
			role="status"
			data-state="terminal-disconnected"
			className="m-0 flex shrink-0 items-center gap-2 border-b border-border bg-[var(--bg-surface)] px-3 py-1.5 text-[13px] text-muted-foreground"
		>
			<WifiOff aria-hidden strokeWidth={1.75} className="size-4 shrink-0" />
			Losing the connection doesn’t stop {name}. You can’t type here until it is back.
		</p>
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
