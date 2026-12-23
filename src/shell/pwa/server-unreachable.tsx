// plans/pwa S1 (W2): the honest offline state.
//
// The service worker can start the app shell with no network, but every byte
// of data comes live from the server (no cached API responses, no offline
// editing). When the boot probe can't reach the server at all, this says so —
// instead of the pair/sign-in page, which would wrongly suggest the device
// lost its access. Trying again re-runs the boot; coming back online does too.

import { useEffect, useRef, useState } from 'react';

import { hostName, OutsidePage } from '@/components/ui/outside-page';
import { PanelButton } from '@/components/ui/panel-button';

export interface ServerUnreachableProps {
	/** Re-run whatever failed. Defaults to a page reload (a fresh boot). */
	onRetry?: () => void;
}

function isOffline(): boolean {
	return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export function ServerUnreachable({ onRetry }: ServerUnreachableProps) {
	const [offline, setOffline] = useState(isOffline);
	const retryRef = useRef(onRetry);
	retryRef.current = onRetry;
	const retry = () => (retryRef.current ?? (() => window.location.reload()))();

	// biome-ignore lint/correctness/useExhaustiveDependencies: retry reads the latest prop through a ref
	useEffect(() => {
		const goOffline = () => setOffline(true);
		const goOnline = () => {
			setOffline(false);
			retry();
		};
		window.addEventListener('offline', goOffline);
		window.addEventListener('online', goOnline);
		return () => {
			window.removeEventListener('offline', goOffline);
			window.removeEventListener('online', goOnline);
		};
	}, []);

	return (
		<OutsidePage
			state="server-unreachable"
			title={offline ? 'You’re offline' : `Couldn’t reach ${hostName()}`}
			lede={
				<p role="alert" className="m-0">
					{offline
						? 'Ikenga needs its server for everything it shows. It tries again when you’re back online.'
						: 'It may be off, asleep or restarting, or on a network this device can’t reach.'}
				</p>
			}
		>
			<div>
				<PanelButton kind="outline" onClick={() => retry()}>
					Try again
				</PanelButton>
			</div>
		</OutsidePage>
	);
}
