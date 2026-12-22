// plans/pwa S4 §7: act on a notification tap once the app is up — the tap
// captured from the URL at boot (`deeplink-capture.ts`) and any tap posted by
// the service worker to this already-open window — and say so when the thing
// was already dealt with elsewhere.

import { BellRing } from 'lucide-react';
import { useEffect } from 'react';

import { Banner } from '@/components/ui/banner';
import { Button } from '@/components/ui/button';
import {
	handlePushOpen,
	onPushOpenMessage,
	type PushOpenHandlers,
	takePushDeepLink,
	usePushOpenStore,
} from '@/lib/pwa/deeplink';
import { isTauri } from '@/lib/transport';
import { openConversation } from '@/shell/conversations/open';
import { useConversationsEnabled } from '@/shell/conversations/store';

/**
 * Consume taps. The workspace passes `navigate`; `/remote` has no routes to go
 * to and passes `openRun`. Both must keep their identity between renders.
 */
export function usePushOpenHandling({ navigate, openRun, openSession }: PushOpenHandlers): void {
	useEffect(() => {
		if (isTauri()) return;
		const first = takePushDeepLink();
		// The tap's URL already opened the right route, so no `navigate`. On a
		// phone boot replaced that route with `/remote`, so `openRun` still runs.
		if (first) void handlePushOpen(first, { openRun, openSession });
		return onPushOpenMessage((msg) => void handlePushOpen(msg, { navigate, openRun, openSession }));
	}, [navigate, openRun, openSession]);
}

/** The "already answered elsewhere" line, if any. */
export function PushOpenNotice({ className }: { className?: string }) {
	const notice = usePushOpenStore((s) => s.notice);
	const clear = usePushOpenStore((s) => s.setNotice);
	if (!notice) return null;
	return (
		<p
			role="status"
			data-state="push-open-notice"
			className={`m-0 flex items-center gap-2 text-[length:var(--text-micro)] text-[var(--fg-muted)] ${className ?? ''}`}
		>
			<BellRing aria-hidden className="size-3.5 flex-none" />
			<span className="min-w-0 flex-1">{notice}</span>
			<button type="button" className="underline" onClick={() => clear(null)}>
				OK
			</button>
		</p>
	);
}

/** Banner-slot entry (`info` tier) for the workspace. */
export function PushOpenBanner() {
	const notice = usePushOpenStore((s) => s.notice);
	const clear = usePushOpenStore((s) => s.setNotice);
	const conversations = useConversationsEnabled();
	usePushOpenHandling({
		navigate: navigateWorkspace,
		openSession: conversations ? openConversation : undefined,
	});
	if (!notice) return null;
	return (
		<Banner
			data-state="push-open"
			tone="info"
			icon={<BellRing />}
			actions={
				<Button size="sm" variant="outline" onClick={() => clear(null)}>
					OK
				</Button>
			}
		>
			{notice}
		</Banner>
	);
}

function navigateWorkspace(path: string): void {
	void import('@/lib/panes/pane-store').then((m) =>
		m.usePaneStore.getState().navigateFocused(path)
	);
}
