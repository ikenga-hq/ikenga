// The echo of one save must not undo the next one, which is still in line
// (`lib/shell/shell-store.echo.test.ts`).

import { beforeEach, expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => ({
	appearance: {} as Record<string, unknown>,
	waiting: [] as (() => void)[],
	/** Holds an answer that has been read already. */
	slow: null as null | Promise<void>,
}));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	settingsReadFile: vi.fn(async () => {
		const read = structuredClone({
			effective: { appearance: disk.appearance },
			personalPresent: true,
			projectPresent: false,
		});
		await disk.slow;
		return read;
	}),
	settingsWriteField: vi.fn(async ({ field, value }: { field: string; value: unknown }) => {
		await new Promise<void>((r) => disk.waiting.push(r));
		disk.appearance[field.replace('appearance.', '')] = value;
	}),
}));

const settle = () => new Promise((r) => setTimeout(r, 5));
const save = async () => {
	disk.waiting.shift()?.();
	await settle();
};

beforeEach(() => {
	disk.appearance = { theme: 'A' };
	disk.waiting = [];
	disk.slow = null;
	localStorage.clear();
	vi.resetModules();
});

it('the theme picked last stays while the one before it is saved', async () => {
	const { useIkengaStore } = await import('./theme-store');
	const s = () => useIkengaStore.getState();
	const seen: string[] = [];
	s().setTheme('B');
	s().setTheme('C');
	useIkengaStore.subscribe((now) => seen.push(now.theme));
	await settle();
	await save();
	const echoed = s().hydrateAppearanceFromRust();
	await settle();
	expect(s().theme).toBe('C');
	while (disk.waiting.length > 0) await save();
	await echoed;
	expect(s().theme).toBe('C');
	expect(new Set(seen)).toEqual(new Set(['C']));
});

it('nor does one picked while the file is being read go back', async () => {
	const { useIkengaStore } = await import('./theme-store');
	const s = () => useIkengaStore.getState();
	let answer = () => {};
	disk.slow = new Promise((r) => {
		answer = r;
	});
	const echoed = s().hydrateAppearanceFromRust();
	await settle();
	s().setTheme('B');
	disk.slow = null;
	answer();
	await settle();
	expect(s().theme).toBe('B');
	while (disk.waiting.length > 0) await save();
	await echoed;
	expect(s().theme).toBe('B');
});

it('a change from outside still arrives', async () => {
	const { useIkengaStore } = await import('./theme-store');
	disk.appearance.theme = 'C';
	await useIkengaStore.getState().hydrateAppearanceFromRust();
	expect(useIkengaStore.getState().theme).toBe('C');
});
