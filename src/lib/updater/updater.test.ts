import { beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ isWindows: false }));
vi.mock('@/lib/platform', async (real) => ({
	...(await real<object>()),
	get isWindows() {
		return platform.isWindows;
	},
}));
const cmd = vi.hoisted(() => ({ quitGo: vi.fn(async (_r: boolean) => {}) }));
vi.mock('@/lib/tauri-cmd', async (real) => ({ ...(await real<object>()), ...cmd }));
const leave = vi.hoisted(() => ({ yes: true, onQuit: null as null | (() => Promise<void>) }));
vi.mock('@/lib/quit/quit', () => ({
	restart: async (go: () => Promise<void>) => {
		if (leave.yes) await go();
		return leave.yes;
	},
	setInstallOnQuit: (f: () => Promise<void>) => {
		leave.onQuit = f;
	},
}));

import { installUpdate, restartApp, type UpdateInfo } from './updater';

const calls: string[] = [];
const info = {
	version: '9.9.9',
	handle: {
		download: async (on: (e: object) => void) => {
			on({ event: 'Started', data: { contentLength: 10 } });
			on({ event: 'Progress', data: { chunkLength: 10 } });
			calls.push('download');
		},
		install: async (o?: { restartAfterInstall?: boolean }) => {
			calls.push(o?.restartAfterInstall === false ? 'install, stay closed' : 'install');
		},
	},
} as unknown as UpdateInfo;

beforeEach(() => {
	calls.length = 0;
	cmd.quitGo.mockClear();
	Object.assign(leave, { yes: true, onQuit: null });
	platform.isWindows = false;
});

describe('an update', () => {
	it('on Windows is only downloaded: installing it ends the app', async () => {
		platform.isWindows = true;
		await installUpdate(info);
		expect(calls).toEqual(['download']);
	});

	it('on Windows is installed after a yes, and not after a no', async () => {
		platform.isWindows = true;
		await installUpdate(info);
		leave.yes = false;
		const before = vi.fn();
		expect(await restartApp(info, before)).toBe(false);
		expect(calls).toEqual(['download']);
		expect(before).not.toHaveBeenCalled();
		leave.yes = true;
		await restartApp(info, before);
		expect(calls).toEqual(['download', 'install']);
		expect(before).toHaveBeenCalledTimes(1);
		expect(cmd.quitGo).not.toHaveBeenCalled();
	});

	it('on Windows goes in when the person quits, and Ikenga stays closed', async () => {
		platform.isWindows = true;
		await installUpdate(info);
		await leave.onQuit?.();
		expect(calls).toEqual(['download', 'install, stay closed']);
	});

	it('elsewhere is put in place at once, and a restart takes it up', async () => {
		await installUpdate(info);
		expect(calls).toEqual(['download', 'install']);
		expect(leave.onQuit).toBeNull();
		await restartApp(info);
		expect(cmd.quitGo).toHaveBeenCalledWith(true);
	});
});
