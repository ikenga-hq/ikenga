// A narrow window folds the sidebar away without touching the saved choice.

import { beforeEach, expect, it } from 'vitest';
import { isSidebarHidden, useShellStore } from './shell-store';

const s = () => useShellStore.getState();
beforeEach(() =>
	useShellStore.setState({ sidebarCollapsed: false, sidebarFolds: false, sidebarUnfolded: false })
);

it('folds in a narrow window, opens on request, and comes back when there is room', () => {
	s().setSidebarFolds(true);
	expect(isSidebarHidden(s())).toBe(true);
	s().toggleSidebar();
	expect(isSidebarHidden(s())).toBe(false);
	s().setSidebarCollapsed(true);
	expect(isSidebarHidden(s())).toBe(true);
	expect(s().sidebarCollapsed).toBe(false);
	s().setSidebarFolds(false);
	expect(isSidebarHidden(s())).toBe(false);
});

it('a sidebar the user closed stays closed through a narrow spell', () => {
	useShellStore.setState({ sidebarCollapsed: true });
	s().setSidebarFolds(true);
	s().toggleSidebar();
	expect(isSidebarHidden(s())).toBe(false);
	s().setSidebarFolds(false);
	expect(isSidebarHidden(s())).toBe(true);
});
