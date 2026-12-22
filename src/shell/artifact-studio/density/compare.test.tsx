import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/tauri-cmd', () => ({ fsRename: vi.fn() }));
vi.mock('@/lib/panes/pane-store', () => ({
	usePaneStore: (pick: (s: unknown) => unknown) =>
		pick({ replaceActiveViewAndPushHistory: vi.fn() }),
}));
vi.mock('@/shell/artifact-studio/renderers', () => ({
	pickRenderer: () => ({ Component: () => null }),
}));
vi.mock('@/shell/artifact-studio/right-rail', () => ({
	RightRail: () => null,
	useRightRailTab: () => ['terminal', vi.fn()],
}));
vi.mock('@/shell/artifact-studio/version-strip', async () => ({
	versionStem: (s: string) => s.replace(/-v\d+$/, ''),
}));

import { StudioCompare } from './compare';

afterEach(cleanup);
const promoteButtons = () =>
	screen.queryAllByRole<HTMLButtonElement>('button', { name: /make main/ });

it.each([
	['/p/foo.html', '/p/foo-v2.html'],
	['/p/foo-v2.html', '/p/foo.html'],
])('offers "make main" only on the side that is not the main version (%s, %s)', (a, b) => {
	render(<StudioCompare paneId="p1" a={a} b={b} />);
	expect(promoteButtons()).toHaveLength(1);
	expect(promoteButtons()[0].disabled).toBe(false);
	expect(screen.getAllByText(/main version/)).toHaveLength(1);
});

it('cannot swap two numbered versions, and the button says why', () => {
	render(<StudioCompare paneId="p1" a="/p/foo-v2.html" b="/p/foo-v3.html" />);
	expect(promoteButtons().map((b) => b.disabled)).toEqual([true, true]);
	expect(promoteButtons()[0].title).toMatch(/main version of the same file/);
});
