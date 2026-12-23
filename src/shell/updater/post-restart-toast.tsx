// The post-restart "Updated to X" toast
// (`designs/system-flows.html?state=update-flow` step 4). It doesn't count
// sessions: a restart ends them, and what comes back is started by hand.
//
// There's no notification-table/toast bus yet (that's WP-40b, unmerged here —
// do-not-touch per the brief); this mounts the shared `FloatingToastChip`
// primitive directly, driven by the cross-restart marker in
// `src/lib/updater/post-restart.ts`. Mount once, near the top of the tree
// (`workspace.tsx`, alongside `<BannerSlot />`) — it renders nothing until a
// marker from *this exact version* is found on boot.

import { CheckCircle2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { FloatingToastChip } from '@/components/ui/floating-toast-chip';
import { consumePendingRestartIfMatching, type PendingRestart } from '@/lib/updater/post-restart';

export function PostRestartUpdateToast() {
	const [pending, setPending] = useState<PendingRestart | null>(null);

	useEffect(() => {
		let cancelled = false;
		void consumePendingRestartIfMatching().then((result) => {
			if (!cancelled && result) setPending(result);
		});
		return () => {
			cancelled = true;
		};
	}, []);

	if (!pending) return null;

	return (
		<div data-state="update-updated">
			<FloatingToastChip
				variant="notice"
				anchor="viewport-top"
				icon={<CheckCircle2 />}
				ttlMs={4000}
				onDismiss={() => setPending(null)}
				label={
					<span>
						Updated to <span className="font-mono">{pending.version}</span>
					</span>
				}
			/>
		</div>
	);
}
