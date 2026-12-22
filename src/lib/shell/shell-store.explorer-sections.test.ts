// A hidden Explorer section is saved to settings and comes back after a
// restart, still hidden and still able to be shown.

import { beforeEach, expect, it, vi } from 'vitest';

const written = vi.hoisted(() => ({ explorerSections: undefined as unknown }));

vi.mock('@/lib/settings/client', () => {
	const result = () => ({
		effective: { workspace: { explorerSections: written.explorerSections } },
		projectId: null,
	});
	const write = async (f: { field: string; value: unknown }) => {
		if (f.field === 'workspace.explorerSections') {
			written.explorerSections = JSON.parse(JSON.stringify(f.value));
		}
		return result();
	};
	return {
		readSettingsFile: vi.fn(async () => result()),
		watchSettings: vi.fn(async () => () => {}),
		writeSettingsField: vi.fn(write),
		writeSettingsFields: vi.fn(async (fields: { field: string; value: unknown }[]) => {
			for (const f of fields) await write(f);
			return result();
		}),
	};
});
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	settingsGetAll: vi.fn(async () => ({})),
	settingsSet: vi.fn(async () => undefined),
}));

async function freshStore() {
	vi.resetModules();
	return (await import('./shell-store')).useShellStore;
}

beforeEach(() => {
	written.explorerSections = undefined;
	localStorage.clear();
	(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
});

it('hidden survives a restart, and showing it again does too', async () => {
	let store = await freshStore();
	const todos = () => store.getState().explorerSections.find((s) => s.id === 'todos');

	store.getState().setExplorerSectionHidden('todos', true);
	await vi.waitFor(() =>
		expect(written.explorerSections).toEqual(
			expect.arrayContaining([expect.objectContaining({ id: 'todos', hidden: true })])
		)
	);

	store = await freshStore();
	expect(todos()?.hidden).toBeUndefined();
	await store.getState().hydrateSettingsFromRust();
	expect(todos()?.hidden).toBe(true);
	expect(store.getState().explorerSections).toHaveLength(8);

	store.getState().setExplorerSectionHidden('todos', false);
	await vi.waitFor(() => expect(JSON.stringify(written.explorerSections)).not.toContain('hidden'));
});

it('a hand-edited non-boolean `hidden` is ignored rather than hiding the section', async () => {
	written.explorerSections = [
		{ id: 'files', source: 'shell', order: 0, collapsed: false, hidden: 'no' },
	];
	const store = await freshStore();
	await store.getState().hydrateSettingsFromRust();
	expect(store.getState().explorerSections).toEqual([
		{ id: 'files', source: 'shell', order: 0, collapsed: false },
	]);
});
