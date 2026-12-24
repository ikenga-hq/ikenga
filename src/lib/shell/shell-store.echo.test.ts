// Each save comes back as an echo: the file changed, so read it again. While later
// saves are still in line, what is in the file is older than what is on screen.

import { beforeEach, expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => ({
	/** As the server keeps it. */
	workspace: {} as Record<string, unknown>,
	/** Saves wait here until the test lets them through. */
	waiting: [] as (() => void)[],
	echo: null as null | (() => Promise<void>),
}));

vi.mock('@/lib/settings/client', () => {
	const read = () => structuredClone({ effective: { workspace: disk.workspace }, projectId: null });
	return {
		readSettingsFile: vi.fn(async () => read()),
		watchSettings: vi.fn(async (onChange: () => Promise<void>) => {
			disk.echo = onChange;
			return () => {};
		}),
		writeSettingsField: vi.fn(async ({ field, value }: { field: string; value: unknown }) => {
			await new Promise<void>((r) => disk.waiting.push(r));
			disk.workspace[field.replace('workspace.', '')] = value;
			return read();
		}),
		writeSettingsFields: vi.fn(async () => read()),
	};
});
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	settingsGetAll: vi.fn(async () =>
		disk.workspace.onboarding ? { 'onboarding.state': JSON.stringify(disk.workspace.onboarding) } : {}
	),
	settingsSet: vi.fn(async (key: string, raw: string) => {
		await new Promise<void>((r) => disk.waiting.push(r));
		if (key === 'onboarding.state') disk.workspace.onboarding = JSON.parse(raw);
	}),
}));

const settle = () => new Promise((r) => setTimeout(r, 5));
/** Let one save reach the disk. */
const save = async () => {
	disk.waiting.shift()?.();
	await settle();
};

beforeEach(() => {
	disk.workspace = {};
	disk.waiting = [];
	localStorage.clear();
	(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
	vi.resetModules();
});

it('first run stays finished while the saves before it echo', async () => {
	const { useShellStore } = await import('./shell-store');
	const finished = () => useShellStore.getState().onboarding.completedAt !== null;
	const seen: boolean[] = [];
	useShellStore.getState().setOnboardingPayload('engine', { agentId: 'codex' });
	useShellStore.getState().finishOnboarding();
	useShellStore.subscribe(() => seen.push(finished()));
	await settle();

	await save();
	const echoed = disk.echo?.();
	await settle();
	expect(finished()).toBe(true);

	while (disk.waiting.length > 0) await save();
	await echoed;
	expect(finished()).toBe(true);
	expect(seen).not.toContain(false);
	expect(disk.workspace.onboarding).toMatchObject({ completedAt: expect.any(Number) });
});

it('nor does something changed while the file is being read go back', async () => {
	const { useShellStore } = await import('./shell-store');
	const client = await import('@/lib/settings/client');
	let answer = () => {};
	vi.mocked(client.readSettingsFile).mockImplementationOnce(async () => {
		const old = structuredClone({ effective: { workspace: disk.workspace }, projectId: null });
		await new Promise<void>((r) => {
			answer = r;
		});
		return old as never;
	});
	const echoed = disk.echo?.();
	await settle();
	useShellStore.getState().finishOnboarding();
	answer();
	await settle();
	expect(useShellStore.getState().onboarding.completedAt).not.toBeNull();
	while (disk.waiting.length > 0) await save();
	await echoed;
	expect(useShellStore.getState().onboarding.completedAt).not.toBeNull();
});

it('a change from outside still arrives', async () => {
	const { useShellStore } = await import('./shell-store');
	disk.workspace.userName = 'Ada';
	await disk.echo?.();
	expect(useShellStore.getState().userName).toBe('Ada');
});
