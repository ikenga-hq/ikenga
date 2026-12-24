// Hiding an Explorer section is undoable from the header's Sections menu.
// Real shell store; the sections themselves are stubbed.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Its search box asks for the project's folders.
vi.mock('./find', () => ({ FindBox: () => null, FindResults: () => null }));
vi.mock('./section-registry', () => {
	const def = (id: string, title: string, defaultOrder: number) => ({
		id,
		title,
		icon: () => null,
		defaultOrder,
		render: () => null,
	});
	return { builtInSections: [def('files', 'Files', 0), def('todos', 'Todos', 1)] };
});

import { createDefaultExplorerSections, useShellStore } from '@/lib/shell/shell-store';
import { Explorer } from './explorer';

beforeEach(() => useShellStore.setState({ explorerSections: createDefaultExplorerSections() }));
afterEach(cleanup);

const header = (id: string) => document.querySelector(`[data-section-id="${id}"]`);

it('hide from the section menu, then bring it back from the header', async () => {
	const user = userEvent.setup();
	render(<Explorer />);
	expect(header('todos')).not.toBeNull();

	fireEvent.contextMenu(header('todos')!);
	await user.click(await screen.findByRole('menuitem', { name: 'Hide section' }));
	await waitFor(() => expect(header('todos')).toBeNull());
	expect(header('files')).not.toBeNull();

	await user.click(await screen.findByRole('button', { name: 'Sections (1 hidden)' }));
	const item = await screen.findByRole('menuitemcheckbox', { name: 'Todos' });
	expect(item.getAttribute('aria-checked')).toBe('false');
	await user.click(item);
	await waitFor(() => expect(header('todos')).not.toBeNull());
});

it('the menu is still there when every section is hidden', () => {
	useShellStore.setState({
		explorerSections: createDefaultExplorerSections().map((s) => ({ ...s, hidden: true })),
	});
	render(<Explorer />);
	expect(header('files')).toBeNull();
	expect(screen.getByRole('button', { name: 'Sections (8 hidden)' })).toBeDefined();
});
