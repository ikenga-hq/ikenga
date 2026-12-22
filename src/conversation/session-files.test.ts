import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	__resetShareModeForTests,
	clearAuthToken,
	markBrowserEntry,
	setShareMode,
} from '@/lib/transport';
import type { SessionFile } from './files';
import { readSessionFile, removeAttachment, uploadAttachment } from './session-files';

// Every browser has this; jsdom doesn't.
Blob.prototype.arrayBuffer ??= function (this: Blob) {
	return new Promise((done) => {
		const reader = new FileReader();
		reader.onload = () => done(reader.result as ArrayBuffer);
		reader.readAsArrayBuffer(this);
	});
};

class FakeXhr {
	static last: FakeXhr;
	static answer: { status: number; body: string } | 'offline' | 'never';
	upload: { onprogress?: (e: unknown) => void } = {};
	onload?: () => void;
	onerror?: () => void;
	onabort?: () => void;
	onloadend?: () => void;
	status = 0;
	responseText = '';
	method = '';
	url = '';
	headers: Record<string, string> = {};
	sent?: File;
	constructor() {
		FakeXhr.last = this;
	}
	open(method: string, url: string) {
		Object.assign(this, { method, url });
	}
	setRequestHeader(k: string, v: string) {
		this.headers[k] = v;
	}
	send(body: File) {
		this.sent = body;
		const a = FakeXhr.answer;
		if (a === 'never') return;
		queueMicrotask(() => {
			this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 4 });
			if (a === 'offline') this.onerror?.();
			else {
				this.status = a.status;
				this.responseText = a.body;
				this.onload?.();
			}
			this.onloadend?.();
		});
	}
	abort() {
		this.onabort?.();
		this.onloadend?.();
	}
}

const file: SessionFile = {
	attachmentId: 'a1',
	path: '/data/a b.txt',
	name: 'a b.txt',
	mime: 'text/plain',
	size: 2,
};
const share = {
	projectKey: '0199d3a0-0000-7000-8000-000000000000/p',
	projectId: 'p',
	projectName: 'P',
	ownerUsername: null,
	role: 'operator',
	scope: 'project',
} as Parameters<typeof setShareMode>[0];
const refuse = (status: number, code: string, error: string) => ({
	status,
	body: JSON.stringify({ ok: false, code, error }),
});

beforeEach(() => {
	clearAuthToken();
	__resetShareModeForTests();
	sessionStorage.clear();
	FakeXhr.answer = { status: 200, body: JSON.stringify(file) };
	vi.stubGlobal('XMLHttpRequest', FakeXhr);
	markBrowserEntry();
});
afterEach(() => vi.unstubAllGlobals());

describe('uploading', () => {
	it('sends the file as the body, and says how far it is', async () => {
		setShareMode(share);
		const progress = vi.fn();
		const given = new File(['hi'], 'a b&c.txt', { type: 'text/plain' });
		expect(await uploadAttachment('s/1', given, { onProgress: progress })).toEqual(file);
		const { method, url, headers, sent } = FakeXhr.last;
		expect(method).toBe('POST');
		const to = new URL(url, 'http://x');
		expect(to.pathname).toBe('/api/sessions/s%2F1/attachments');
		expect(to.searchParams.get('name')).toBe('a b&c.txt');
		expect(to.searchParams.get('mime')).toBe('text/plain');
		expect(headers['X-Ikenga-Share']).toBe(share?.projectKey);
		expect(sent).toBe(given);
		expect(progress).toHaveBeenCalledWith(0.25);
	});

	it('says why it was refused', async () => {
		const f = new File(['hi'], 'a.txt');
		FakeXhr.answer = refuse(403, 'disabled', 'Conversations are turned off.');
		await expect(uploadAttachment('s', f)).rejects.toMatchObject({
			code: 'disabled',
			message: 'Conversations are turned off.',
		});
		FakeXhr.answer = { status: 413, body: '<html>' };
		await expect(uploadAttachment('s', f)).rejects.toThrow('Files can be up to 25 MB.');
		FakeXhr.answer = 'offline';
		await expect(uploadAttachment('s', f)).rejects.toThrow(/reach the server/);
	});

	it('refuses a file that is too large without sending any of it', async () => {
		const before = FakeXhr.last;
		const big = new File(['x'], 'big');
		Object.defineProperty(big, 'size', { value: 25 * 1024 * 1024 + 1 });
		await expect(uploadAttachment('s', big)).rejects.toMatchObject({ code: 'too_large' });
		expect(FakeXhr.last).toBe(before);
	});

	it('stops when told', async () => {
		FakeXhr.answer = 'never';
		const stop = new AbortController();
		const going = uploadAttachment('s', new File(['hi'], 'a'), { signal: stop.signal });
		await vi.waitFor(() => expect(FakeXhr.last.sent?.name).toBe('a'));
		stop.abort();
		await expect(going).rejects.toMatchObject({ name: 'AbortError' });
	});

	it('knows a HEIC photo by its content, and says when it cannot be converted', async () => {
		// jsdom decodes nothing, like a browser without the codec.
		vi.stubGlobal(
			'Image',
			class {
				decode = () => Promise.reject(new Error('no codec'));
			}
		);
		URL.createObjectURL = vi.fn(() => 'blob:x');
		URL.revokeObjectURL = vi.fn();
		const heic = new File(['\0\0\0\x18ftypheic....'], 'IMG_1.jpg');
		await expect(uploadAttachment('s', heic)).rejects.toMatchObject({ code: 'heic' });
		const jpeg = new File(
			[new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1])],
			'IMG_2.HEIC'
		);
		await uploadAttachment('s', jpeg);
		expect(FakeXhr.last.sent).toBe(jpeg);
	});
});

describe('reading and taking back', () => {
	const answer = (status: number, body = '') => {
		const f = vi.fn(async (_url: string, _init: RequestInit) => new Response(body, { status }));
		vi.stubGlobal('fetch', f);
		return f;
	};

	it('reads an attachment by its id and a project file by its path', async () => {
		const f = answer(200, 'hi');
		const blob = await readSessionFile('s', file);
		expect(blob.type).toBe('text/plain');
		expect(blob.size).toBe(2);
		await readSessionFile('s', { ...file, attachmentId: null });
		expect(f.mock.calls.map((c) => c[0])).toEqual([
			'/api/sessions/s/attachments/a1',
			'/api/fs/download?path=%2Fdata%2Fa+b.txt',
		]);
	});

	it('never makes a page of its own origin out of a file', async () => {
		answer(200, '<script>');
		for (const mime of ['text/html', 'application/xhtml+xml', 'text/javascript']) {
			expect((await readSessionFile('s', { ...file, mime })).type).toBe('text/plain');
		}
		const svg = await readSessionFile('s', { ...file, mime: 'image/svg+xml' });
		expect(svg.type).toBe('image/svg+xml');
	});

	it('says a missing file is gone, which is fine when taking it back', async () => {
		answer(404);
		await expect(readSessionFile('s', file)).rejects.toMatchObject({ code: 'gone' });
		await removeAttachment('s', 'a1');
		const { status, body } = refuse(409, 'attachment_sent', 'A message carries this file.');
		answer(status, body);
		await expect(removeAttachment('s', 'a1')).rejects.toThrow('A message carries this file.');
	});
});
