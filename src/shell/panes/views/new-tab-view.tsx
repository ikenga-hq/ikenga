// A pane with nothing open in it.

import { useRef, useState } from 'react';
import { usePaneStore } from '@/lib/panes/pane-store';
import { findLeaf } from '@/lib/panes/pane-reducer';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { NewTabMenu, useAnchorRect } from '../new-tab-menu';

export function NewTabView({ paneId }: { paneId: string }) {
	const leaf = usePaneStore((s) => findLeaf(s.root, paneId));
	const [open, setOpen] = useState(false);
	const button = useRef<HTMLButtonElement | null>(null);
	const anchor = useAnchorRect(open, button);
	if (!leaf) return null;
	return (
		<section
			aria-label="Nothing open here"
			className="flex h-full flex-col items-start justify-center gap-3 overflow-y-auto px-4 text-[13px] sm:px-6"
		>
			<h2 className="text-[15px] font-semibold text-foreground">Nothing open here</h2>
			<p className="max-w-[44ch] text-muted-foreground">
				Open a session or a file, or drag a tab in from another pane.
			</p>
			<PanelButton
				ref={button}
				kind="outline"
				aria-haspopup="dialog"
				aria-expanded={open}
				onClick={() => setOpen((v) => !v)}
			>
				Open something
			</PanelButton>
			<NewTabMenu leaf={leaf} open={open} onClose={() => setOpen(false)} anchor={anchor} />
		</section>
	);
}
