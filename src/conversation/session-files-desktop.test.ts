// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const cmd = vi.hoisted(() => ({
	fsRead: vi.fn(),
	sessionAttach: vi.fn(),
	sessionAttachmentRead: vi.fn(),
	sessionAttachmentRemove: vi.fn(),
}));
vi.mock('@/lib/tauri-cmd', () => cmd);
vi.mock('@/lib/transport', () => ({
	isBrowserHost: () => false,
	currentShare: () => null,
	transportToken: () => null,
}));

import { MAX_ATTACHMENT_BYTES, type SessionFile } from './files';
import { readSessionFile, removeAttachment, uploadAttachment } from './session-files';

const kept: SessionFile = {
	attachmentId: 'a1',
	path: '/data/session-files/s1/a1/notes.txt',
	name: 'notes.txt',
	mime: 'text/plain',
	size: 2,
};
const inProject = { ...kept, attachmentId: null, path: '/work/notes.txt' };
const notes = () => new File(['hi'], 'notes.txt', { type: 'text/plain' });

// jsdom's Blob has no `arrayBuffer`.
Blob.prototype.arrayBuffer ??= function (this: Blob) {
	return new Promise((resolve) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result as ArrayBuffer);
		reader.readAsArrayBuffer(this);
	});
};

beforeEach(() => {
	for (const f of Object.values(cmd)) f.mockReset();
	cmd.sessionAttachmentRemove.mockResolvedValue(undefined);
});

describe('files of a conversation on the desktop', () => {
	it('attaches a file whole', async () => {
		cmd.sessionAttach.mockResolvedValue(kept);
		const onProgress = vi.fn();
		expect(await uploadAttachment('s1', notes(), { onProgress })).toEqual(kept);
		expect(cmd.sessionAttach).toHaveBeenCalledWith('s1', 'notes.txt', 'text/plain', btoa('hi'));
		expect(onProgress).toHaveBeenLastCalledWith(1);
	});

	it('refuses a file that is too large before reading it', async () => {
		const big = notes();
		Object.defineProperty(big, 'size', { value: MAX_ATTACHMENT_BYTES + 1 });
		await expect(uploadAttachment('s1', big)).rejects.toThrow('up to 25 MB');
		expect(cmd.sessionAttach).not.toHaveBeenCalled();
	});

	it('takes back what was attached after it was stopped', async () => {
		const stop = new AbortController();
		cmd.sessionAttach.mockImplementation(async () => {
			stop.abort();
			return kept;
		});
		const upload = uploadAttachment('s1', notes(), { signal: stop.signal });
		await expect(upload).rejects.toMatchObject({ name: 'AbortError' });
		expect(cmd.sessionAttachmentRemove).toHaveBeenCalledWith('s1', 'a1');
	});

	it('says why in a sentence, without the code', async () => {
		cmd.sessionAttachmentRemove.mockRejectedValue(
			'session_attachment_remove: attachment_sent: A message carries this file.'
		);
		await expect(removeAttachment('s1', 'a1')).rejects.toMatchObject({
			code: 'attachment_sent',
			message: 'A message carries this file.',
		});
		cmd.sessionAttachmentRemove.mockRejectedValue('session_attachment_remove: not_found: Gone.');
		await removeAttachment('s1', 'a1');
	});

	it('reads an attachment, and a project file', async () => {
		cmd.sessionAttachmentRead.mockResolvedValue(new Uint8Array([104, 105]).buffer);
		const blob = await readSessionFile('s1', kept);
		expect([blob.size, blob.type]).toEqual([2, 'text/plain']);
		cmd.fsRead.mockResolvedValue({ bytes: [104], mime: 'text/plain' });
		expect((await readSessionFile('s1', inProject)).size).toBe(1);
		expect(cmd.fsRead).toHaveBeenCalledWith('/work/notes.txt');
	});

	it('says `gone` for a file that is not there, and only then', async () => {
		cmd.sessionAttachmentRead.mockRejectedValue(
			'session_attachment_read: not_found: That file is no longer here.'
		);
		await expect(readSessionFile('s1', kept)).rejects.toMatchObject({ code: 'gone' });
		cmd.fsRead.mockRejectedValueOnce('read failed: No such file or directory (os error 2)');
		await expect(readSessionFile('s1', inProject)).rejects.toMatchObject({ code: 'gone' });
		cmd.fsRead.mockRejectedValueOnce('path not allowed');
		await expect(readSessionFile('s1', inProject)).rejects.toThrow('path not allowed');
	});
});
