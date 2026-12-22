import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cmd = vi.hoisted(() => ({
	quitGo: vi.fn(async (_restart: boolean) => {}),
	quitHeard: vi.fn(async (_seq: number) => {}),
	quitStay: vi.fn(async () => {}),
}));
vi.mock('@/lib/tauri-cmd', async (real) => ({ ...(await real<object>()), ...cmd }));
const look = vi.hoisted(() => ({ lookAround: vi.fn() }));
vi.mock('./look', async (real) => ({ ...(await real<object>()), ...look }));
const win = vi.hoisted(() => ({ saveHere: vi.fn(), askOtherWindows: vi.fn() }));
vi.mock('./windows', async (real) => ({ ...(await real<object>()), ...win }));

import type { Around, AtWork } from './look';
import { onAsked, quit, restart, setInstallOnQuit, useLeaveAsk } from './quit';

const agent = (n: string): AtWork => ({ key: `terminal:${n}`, kind: 'terminal', name: n });
const around = (p: Partial<Around> = {}): Around => ({
	running: [],
	unsaved: [],
	lost: [],
	unsure: false,
	...p,
});
const asked = () =>
	vi.waitFor(() => {
		const { ask } = useLeaveAsk.getState();
		if (!ask) throw new Error('no question');
		return ask;
	});
const answer = (a: 'save' | 'leave' | null) => useLeaveAsk.getState().reply(a);

beforeEach(() => {
	for (const f of Object.values(cmd)) f.mockClear();
	look.lookAround.mockReset().mockResolvedValue(around());
	win.saveHere.mockReset().mockResolvedValue([]);
	win.askOtherWindows
		.mockReset()
		.mockResolvedValue({ unsaved: [], lost: [], problems: [], silent: false });
	useLeaveAsk.setState({ ask: null, hosts: 1, reply: () => {} });
	setInstallOnQuit(null);
});
afterEach(() => setInstallOnQuit(null));

describe('quitting', () => {
	it('goes at once when nothing runs and nothing is unsaved', async () => {
		await quit();
		expect(useLeaveAsk.getState().ask).toBeNull();
		expect(cmd.quitGo).toHaveBeenCalledWith(false);
	});

	it('asks when it can’t be told', async () => {
		look.lookAround.mockResolvedValue(around({ unsure: true }));
		const done = quit();
		await asked();
		answer(null);
		await done;
		expect(cmd.quitGo).not.toHaveBeenCalled();
		expect(cmd.quitStay).toHaveBeenCalledTimes(1);
	});

	it('looks again after the answer, and asks about what is new', async () => {
		look.lookAround
			.mockResolvedValueOnce(around({ running: [agent('a')] }))
			.mockResolvedValue(around({ running: [agent('a'), agent('b')] }));
		const done = quit();
		expect((await asked()).more).toBe(false);
		answer('leave');
		await vi.waitFor(() => expect(useLeaveAsk.getState().ask?.more).toBe(true));
		expect(cmd.quitGo).not.toHaveBeenCalled();
		answer('leave');
		await done;
		expect(cmd.quitGo).toHaveBeenCalledTimes(1);
	});

	it('saves, here and in the other windows, before it goes', async () => {
		look.lookAround
			.mockResolvedValueOnce(around({ unsaved: ['a.md'] }))
			.mockResolvedValue(around());
		const done = quit();
		await asked();
		answer('save');
		await done;
		expect(win.saveHere).toHaveBeenCalledTimes(1);
		expect(win.askOtherWindows).toHaveBeenCalledWith(true);
		expect(cmd.quitGo).toHaveBeenCalledTimes(1);
	});

	it('ends nothing when a file can’t be saved, and says why', async () => {
		look.lookAround.mockResolvedValue(around({ unsaved: ['a.md'], running: [agent('a')] }));
		win.saveHere.mockResolvedValue([{ name: 'a.md', why: 'The disk is full.' }]);
		const done = quit();
		await asked();
		answer('save');
		await vi.waitFor(() =>
			expect(useLeaveAsk.getState().ask?.problems).toEqual([
				{ name: 'a.md', why: 'The disk is full.' },
			])
		);
		expect(cmd.quitGo).not.toHaveBeenCalled();
		answer(null);
		await done;
	});

	it('never takes a file that is still unsaved after Save for agreed', async () => {
		look.lookAround.mockResolvedValue(around({ unsaved: ['a.md'] }));
		const done = quit();
		await asked();
		answer('save');
		await vi.waitFor(() => expect(useLeaveAsk.getState().ask?.more).toBe(true));
		expect(cmd.quitGo).not.toHaveBeenCalled();
		answer(null);
		await done;
	});

	it('a second try leaves the first question up', async () => {
		look.lookAround.mockResolvedValue(around({ running: [agent('a')] }));
		const first = quit();
		const ask = await asked();
		await quit();
		await onAsked(7, true);
		expect(useLeaveAsk.getState().ask).toBe(ask);
		expect(cmd.quitStay).not.toHaveBeenCalled();
		expect(cmd.quitHeard).toHaveBeenCalledWith(7);
		answer(null);
		await first;
	});

	it('says nothing to Rust when the question can’t be shown', async () => {
		await onAsked(1, false);
		useLeaveAsk.setState({ hosts: 0 });
		await onAsked(2, true);
		expect(cmd.quitHeard).not.toHaveBeenCalled();
		expect(cmd.quitGo).not.toHaveBeenCalled();
	});

	it('installs a waiting update on the way out, and quits even if that fails', async () => {
		const install = vi.fn().mockRejectedValue(new Error('no'));
		setInstallOnQuit(install);
		await quit();
		expect(install).toHaveBeenCalledTimes(1);
		expect(cmd.quitGo).toHaveBeenCalledWith(false);
	});
});

describe('restarting', () => {
	it('asks first, and does what restarts it only on a yes', async () => {
		look.lookAround.mockResolvedValue(around({ running: [agent('a')] }));
		const go = vi.fn(async () => {});
		const no = restart(go);
		expect((await asked()).how).toBe('restart');
		answer(null);
		expect(await no).toBe(false);
		expect(go).not.toHaveBeenCalled();
		const yes = restart(go);
		await asked();
		answer('leave');
		expect(await yes).toBe(true);
		expect(go).toHaveBeenCalledTimes(1);
	});
});
