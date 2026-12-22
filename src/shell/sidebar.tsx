import { useShellStore } from '@/lib/shell/shell-store';
import { ChiSidebar } from './chi-sidebar';
import { Explorer } from './explorer/explorer';

export function Sidebar() {
	const activeMode = useShellStore((s) => s.activeMode);

	if (activeMode === 'chi') {
		return (
			<nav aria-label="Chi sidebar" className="flex h-full flex-col border-r border-border bg-card">
				<ChiSidebar />
			</nav>
		);
	}

	// Ngwa shows only this project's equipment; Project shows the whole Explorer.
	// Settings has no sidebar of its own: D-03 puts the section nav inside the
	// pane (`shell/settings/nav.tsx`), so the sidebar stays the Explorer rather
	// than listing the same nine sections a second time.
	return (
		<nav
			aria-label="Explorer sidebar"
			className="flex h-full flex-col border-r border-border bg-card"
		>
			<Explorer only={activeMode === 'ngwa' ? 'ngwa-project' : undefined} />
		</nav>
	);
}
