// Settings › Layout: the Project sidebar's sections, over the same stored
// state the sidebar's own menu uses.

import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/shell/explorer/section-registry', () => ({
	builtInSections: [
		{ id: 'files', title: 'Files' },
		{ id: 'artifacts', title: 'Artifacts' },
		{ id: 'sessions', title: 'Sessions' },
	],
}));
vi.mock('@/lib/settings/client', async (orig) => ({
	...(await orig<typeof import('@/lib/settings/client')>()),
	writeSettingsField: vi.fn(async () => ({})),
}));

import { createDefaultExplorerSections, useShellStore } from '@/lib/shell/shell-store';
import { SidebarSections } from './layout';

const order = () =>
	[...document.querySelectorAll<HTMLElement>('[data-sidebar-section]')]
		.map((e) => e.dataset.sidebarSection)
		.slice(0, 3);
const hidden = (id: string) =>
	useShellStore.getState().explorerSections.find((s) => s.id === id)?.hidden === true;

beforeEach(() => useShellStore.setState({ explorerSections: createDefaultExplorerSections() }));
afterEach(cleanup);

describe('the Project sidebar’s sections', () => {
	it('hides and brings back a section', async () => {
		render(<SidebarSections />);
		expect(screen.getByText('8 of 8 shown')).toBeTruthy();
		await userEvent.click(screen.getByRole('switch', { name: 'Show Artifacts' }));
		expect(hidden('artifacts')).toBe(true);
		expect(screen.getByText('7 of 8 shown')).toBeTruthy();
		await userEvent.click(screen.getByRole('switch', { name: 'Show Artifacts' }));
		expect(hidden('artifacts')).toBe(false);
	});

	it('moves a section, stepping over a hidden one', async () => {
		render(<SidebarSections />);
		expect(order()).toEqual(['files', 'sessions', 'artifacts']);
		await userEvent.click(screen.getByRole('switch', { name: 'Show Sessions' }));
		await userEvent.click(screen.getByRole('button', { name: 'Move Artifacts up' }));
		expect(order()[0]).toBe('artifacts');
		expect(
			screen.getByRole<HTMLButtonElement>('button', { name: 'Move Artifacts up' }).disabled
		).toBe(true);
	});

	it('follows a change made in the sidebar itself', async () => {
		render(<SidebarSections />);
		useShellStore.getState().setExplorerSectionHidden('files', true);
		expect((await screen.findByText('7 of 8 shown')).textContent).toBeTruthy();
		expect(screen.getByRole('switch', { name: 'Show Files' }).getAttribute('aria-checked')).toBe(
			'false'
		);
	});
});
