// Home › Quick actions: the two shell verbs do what they say, and only show
// a shortcut that is really bound to that verb.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	addTab: vi.fn(),
	navigateFocused: vi.fn(),
	createClaude: vi.fn(() => 'term-1'),
}));

vi.mock('@/lib/panes/pane-store', () => {
	const state = {
		focusedId: 'pane-1',
		addTab: mocks.addTab,
		navigateFocused: mocks.navigateFocused,
	};
	return {
		usePaneStore: Object.assign((sel: (s: typeof state) => unknown) => sel(state), {
			getState: () => state,
		}),
	};
});
// Ships a `.css` import vitest can't load; Quick actions doesn't draw on it.
vi.mock('@ikenga/contract/canvas', () => ({ Canvas: () => null }));
vi.mock('@/terminal/single-terminal', () => ({ createClaudeTerminalSession: mocks.createClaude }));
vi.mock('@/shell/palette-actions', () => ({
	useAllSkillActions: () => ({ data: [], isLoading: false, isError: false, refetch: vi.fn() }),
}));

import { DEFAULT_KEYMAP } from '@/lib/keymap/defaults';
import { labelFor, setEffectiveKeymap } from '@/lib/keymap/registry';
import { QuickBody } from './widget-canvas';

function renderQuick() {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<QuickBody />
		</QueryClientProvider>
	);
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
	cleanup();
	setEffectiveKeymap(DEFAULT_KEYMAP);
});

describe('Home quick actions', () => {
	it('"New Claude session" opens a Claude terminal in the focused pane', async () => {
		renderQuick();
		await userEvent.click(screen.getByRole('button', { name: /New Claude session/ }));
		expect(mocks.createClaude).toHaveBeenCalledTimes(1);
		expect(mocks.addTab).toHaveBeenCalledWith('pane-1', { kind: 'terminal', sessionId: 'term-1' });
		expect(mocks.navigateFocused).not.toHaveBeenCalled();
	});

	it('shows the live binding of that command, rebinds included', () => {
		setEffectiveKeymap(
			DEFAULT_KEYMAP.map((e) =>
				e.command === 'pane.new-claude-terminal' ? { ...e, key: 'alt+shift+y' } : e
			)
		);
		renderQuick();
		const row = screen.getByRole('button', { name: /New Claude session/ });
		const shown = row.querySelector('kbd')?.textContent;
		expect(shown).toBe(labelFor('pane.new-claude-terminal'));
		expect(shown).toMatch(/Y/i);
	});

	it('"Open scratchpad" goes to the scratchpads and shows no shortcut, as it has none', async () => {
		renderQuick();
		const row = screen.getByRole('button', { name: /Open scratchpad/ });
		expect(row.querySelector('kbd')).toBeNull();
		expect(within(row).queryByText(/⌘|Ctrl/)).toBeNull();
		await userEvent.click(row);
		expect(mocks.navigateFocused).toHaveBeenCalledWith('/scratchpads');
	});
});
