// Moving around Ngwa from outside the page: the sidebar's half of the shared
// address (`lib/ngwa/location`).

import { type NgwaLocation, readNgwaLocation } from '@/lib/ngwa/location';
import { findLeaf } from '@/lib/panes/pane-reducer';
import { usePaneStore } from '@/lib/panes/pane-store';
import { isSidebarHidden, useShellStore } from '@/lib/shell/shell-store';

function focusedPath(s: ReturnType<typeof usePaneStore.getState>): string | null {
	const leaf = findLeaf(s.root, s.focusedId);
	const tab = leaf?.tabs[leaf.activeTabIdx];
	return tab?.kind === 'route' ? tab.path : null;
}

/** Where the focused pane is in Ngwa, or null when it shows something else. */
export function useNgwaLocation(): NgwaLocation | null {
	const path = usePaneStore(focusedPath);
	return readNgwaLocation(path);
}

/** Open an Ngwa address in the focused pane. */
export function goNgwa(path: string): void {
	usePaneStore.getState().navigateFocused(path);
}

/** Ngwa's sidebar is on screen, so the page needn't repeat it. */
export function useNgwaSidebarShown(): boolean {
	return useShellStore((s) => s.activeMode === 'ngwa' && !isSidebarHidden(s));
}
