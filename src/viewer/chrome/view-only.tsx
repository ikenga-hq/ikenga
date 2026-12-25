// Under a file that someone was given to read, why there is no Edit.

import { Lock } from 'lucide-react';

export function ViewOnly() {
	return (
		<p
			data-state="view-only"
			className="flex shrink-0 items-center gap-2 border-t border-border bg-[var(--bg-surface)] px-4 py-2 text-xs text-muted-foreground"
		>
			<Lock aria-hidden className="h-3.5 w-3.5 shrink-0" />
			View only. This is shared with you to read.
		</p>
	);
}
