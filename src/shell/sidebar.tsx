import { useShellStore } from '@/lib/shell/shell-store';
import { ChiSidebar } from './chi-sidebar';
import { Explorer } from './explorer/explorer';
import { NgwaSidebar } from './ngwa/ngwa-sidebar';

const NAV = 'flex h-full flex-col border-r border-border bg-card';

export function Sidebar() {
	const activeMode = useShellStore((s) => s.activeMode);

	if (activeMode === 'chi') {
		return (
			<nav aria-label="Chi sidebar" className={NAV}>
				<ChiSidebar />
			</nav>
		);
	}
	if (activeMode === 'ngwa') {
		return (
			<nav aria-label="Ngwa" className={NAV}>
				<NgwaSidebar />
			</nav>
		);
	}

	// Settings has no sidebar of its own: D-03 puts the section nav inside the
	// pane (`shell/settings/nav.tsx`), so the sidebar stays the Explorer rather
	// than listing the same nine sections a second time.
	return (
		<nav aria-label="Explorer sidebar" className={NAV}>
			<Explorer />
		</nav>
	);
}
