import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

import { useShellStore } from '@/lib/shell/shell-store';
import { Sidebar } from './sidebar';

vi.mock('@/lib/shell/shell-store');
vi.mock('./explorer/explorer', () => ({
	Explorer: ({ only }: { only?: string }) => <div data-testid="explorer" data-only={only ?? ''} />,
}));

vi.mock('./chi-sidebar', () => ({ ChiSidebar: () => <div data-testid="chi-sidebar" /> }));

function renderIn(activeMode: string) {
	(useShellStore as unknown as ReturnType<typeof vi.fn>).mockImplementation(
		(selector: (s: { activeMode: string }) => unknown) => selector({ activeMode })
	);
	render(<Sidebar />);
	return screen.queryByTestId('explorer')?.getAttribute('data-only') ?? null;
}

describe('Sidebar body per rail mode (D-01, D-03)', () => {
	afterEach(cleanup);

	it('Project shows the whole Explorer', () => {
		expect(renderIn('project')).toBe('');
	});

	it('Chi shows its session list and Ngwa the project equipment', () => {
		expect(renderIn('chi')).toBeNull();
		expect(screen.getByTestId('chi-sidebar')).toBeTruthy();
		cleanup();
		expect(renderIn('ngwa')).toBe('ngwa-project');
	});

	it('Settings shows the Explorer, not a second copy of the section nav', () => {
		expect(renderIn('settings')).toBe('');
		expect(screen.queryByText('Appearance')).toBeNull();
	});
});
