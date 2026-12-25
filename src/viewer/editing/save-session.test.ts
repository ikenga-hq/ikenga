import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	fsRead: mocks.read,
	fsWriteText: mocks.write,
}));

import { sessionKey, useEditingStore } from '@/lib/editing/editing-store';
import { CHANGED_ON_DISK, offerSave, saveSession } from './save-session';

const key = sessionKey('/w/a.json', 'p');
const bytes = (s: string) => ({ bytes: [...new TextEncoder().encode(s)] });
const stashed = (draft: string, base: string) =>
	useEditingStore.getState().upsert(key, {
		path: '/w/a.json',
		paneId: 'p',
		mounted: false,
		dirty: true,
		stash: { draft, base, meta: { eol: '\n', bom: false } },
	});

beforeEach(() => {
	vi.resetAllMocks();
	useEditingStore.setState({ sessions: {} });
});

describe('saving a draft whose tab is out of view', () => {
	it('writes it with the file’s own line endings, and is done with it', async () => {
		mocks.read.mockResolvedValue(bytes('a\r\n'));
		stashed('b\n', 'a\n');
		await expect(saveSession(key)).resolves.toBeNull();
		expect(mocks.write).toHaveBeenCalledWith('/w/a.json', 'b\r\n');
		expect(useEditingStore.getState().sessions[key]).toBeUndefined();
	});

	it.each([
		['changed on disk', () => mocks.read.mockResolvedValue(bytes('c\n')), CHANGED_ON_DISK],
		['is gone', () => mocks.read.mockRejectedValue(new Error('x')), /isn’t on disk any more/],
		[
			'can’t be written',
			() => {
				mocks.read.mockResolvedValue(bytes('a\n'));
				mocks.write.mockRejectedValue(new Error('disk full'));
			},
			'disk full',
		],
	])('keeps the draft when the file %s', async (_, arrange, why) => {
		arrange();
		stashed('b\n', 'a\n');
		const said = await saveSession(key);
		if (typeof why === 'string') expect(said).toBe(why);
		else expect(said).toMatch(why);
		expect(useEditingStore.getState().sessions[key]?.stash?.draft).toBe('b\n');
	});

	it('writes nothing its editor would refuse', async () => {
		offerSave(key, async () => ({ ok: false, format: 'JSON', message: 'line 2 needs a comma' }), async () => null)();
		stashed('{', '{}');
		await expect(saveSession(key)).resolves.toBe('Line 2 needs a comma.');
		expect(mocks.read).not.toHaveBeenCalled();
	});
});

it('asks an open editor to save, and passes on why it couldn’t', async () => {
	useEditingStore.getState().upsert(key, { path: '/w/a.json', paneId: 'p', mounted: true });
	const save = vi.fn().mockResolvedValueOnce('No room.').mockResolvedValueOnce(null);
	const off = offerSave(key, null, save);
	await expect(saveSession(key)).resolves.toBe('No room.');
	await expect(saveSession(key)).resolves.toBeNull();
	off();
	await expect(saveSession(key)).resolves.toMatch(/couldn’t be saved/);
});
