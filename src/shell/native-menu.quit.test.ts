// The Mac's Quit is Ikenga's own item, and Rust answers it: macOS's would end
// the app past any question, and one answered here wouldn't work on a page
// that hangs.

import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';

const made = vi.hoisted(() => ({ items: [] as Record<string, unknown>[], roles: [] as unknown[] }));
vi.mock('@/lib/platform', async (real) => ({ ...(await real<object>()), isMac: true }));
vi.mock('@/lib/transport', async (real) => ({ ...(await real<object>()), isTauri: () => true }));
vi.mock('@tauri-apps/api/menu', () => {
	const res = { close: async () => {}, setAsAppMenu: async () => null };
	const keep = async <T>(list: T[], one: T) => {
		list.push(one);
		return res;
	};
	return {
		Menu: { new: async () => res },
		Submenu: { new: async () => res },
		MenuItem: { new: (o: Record<string, unknown>) => keep(made.items, o) },
		PredefinedMenuItem: { new: (o: { item: unknown }) => keep(made.roles, o.item) },
	};
});

import { installNativeMenu, QUIT_MENU_ID } from './native-menu';

it('puts Ikenga’s own Quit in the menu, not macOS’s', async () => {
	await installNativeMenu();
	const quit = made.items.filter((i) => i.id === QUIT_MENU_ID);
	expect(quit).toEqual([{ id: QUIT_MENU_ID, text: 'Quit Ikenga', accelerator: 'Cmd+Q' }]);
	expect(made.roles).toContain('Hide');
	expect(made.roles).not.toContain('Quit');
	// The same word on both sides.
	expect(readFileSync('src-tauri/src/quit.rs', 'utf8')).toContain(
		`pub const MENU_ID: &str = "${QUIT_MENU_ID}"`
	);
});
