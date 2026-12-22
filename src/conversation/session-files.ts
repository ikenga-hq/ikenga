// Files of a conversation: uploading, taking back and reading them
// (docs/chat/spec.md §6.6; server: `server/session_files.rs`).

import { fsRead } from '@/lib/tauri-cmd';
import { currentShare, isBrowserHost, transportToken } from '@/lib/transport';
import { fsDownloadUrl } from '@/lib/transport/fs-download';
import { MAX_ATTACHMENT_BYTES, type SessionFile } from './files';

/** `code` is the server's (`too_large`, `disabled`, …), or `gone` for a file
 *  that no longer exists. The message is a sentence to show. */
export class SessionFileError extends Error {
	constructor(
		readonly code: string,
		message: string
	) {
		super(message);
		this.name = 'SessionFileError';
	}
}

const gone = () => new SessionFileError('gone', 'This file is no longer there.');
const NO_CONNECTION = "Couldn't reach the server. Check your connection and try again.";
/** The desktop's own commands for these are docs/chat/build.md's part 2. */
const notHere = () =>
	new SessionFileError('unavailable', "Attachments aren't available in the desktop app yet.");

const url = (sessionId: string, attachmentId?: string) => {
	const all = `/api/sessions/${encodeURIComponent(sessionId)}/attachments`;
	return attachmentId ? `${all}/${encodeURIComponent(attachmentId)}` : all;
};

/** What `invoke` sends to say who is asking. Under T1, and on a paired
 *  device, that is a cookie the browser adds itself. */
function credentials(): Record<string, string> {
	const token = transportToken();
	const share = currentShare();
	return {
		...(token ? { Authorization: `Bearer ${token}` } : {}),
		...(share ? { 'X-Ikenga-Share': share.projectKey } : {}),
	};
}

/** The server's reason for refusing, and the sign-in dialog if that is why. */
async function refusal(status: number, body: string, fallback: string): Promise<Error> {
	if (status === 401) {
		const { useReauthStore } = await import('@/lib/transport/reauth-store');
		const reauth = useReauthStore.getState();
		if (!reauth.isOpen) reauth.showReauth();
	}
	let said: { code?: unknown; error?: unknown } = {};
	try {
		said = JSON.parse(body) ?? {};
	} catch {
		// Not the server itself: a proxy in front of it.
	}
	const message = typeof said.error === 'string' && said.error ? said.error : fallback;
	return new SessionFileError(
		typeof said.code === 'string' ? said.code : `http_${status}`,
		status === 413 ? tooLarge().message : message
	);
}

const tooLarge = () =>
	new SessionFileError('too_large', `Files can be up to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);

/** Upload one file. HEIC becomes JPEG first. Rejects with a sentence to show. */
export async function uploadAttachment(
	sessionId: string,
	file: File,
	opts: { onProgress?: (fraction: number) => void; signal?: AbortSignal } = {}
): Promise<SessionFile> {
	if (!isBrowserHost()) throw notHere();
	const ready = (await isHeic(file)) ? await heicToJpeg(file) : file;
	opts.signal?.throwIfAborted();
	if (ready.size > MAX_ATTACHMENT_BYTES) throw tooLarge();
	const query = new URLSearchParams({ name: ready.name });
	if (ready.type) query.set('mime', ready.type);
	// `fetch` can't say how much has been sent.
	const xhr = new XMLHttpRequest();
	const { status, body } = await new Promise<{ status: number; body: string }>(
		(resolve, reject) => {
			const abort = () => xhr.abort();
			xhr.upload.onprogress = (e) => {
				if (e.lengthComputable && e.total > 0) opts.onProgress?.(e.loaded / e.total);
			};
			xhr.onload = () => resolve({ status: xhr.status, body: xhr.responseText });
			xhr.onerror = () => reject(new SessionFileError('offline', NO_CONNECTION));
			xhr.onabort = () =>
				reject(opts.signal?.reason ?? new DOMException('Upload stopped', 'AbortError'));
			xhr.onloadend = () => opts.signal?.removeEventListener('abort', abort);
			opts.signal?.addEventListener('abort', abort, { once: true });
			xhr.open('POST', `${url(sessionId)}?${query}`);
			for (const [k, v] of Object.entries(credentials())) xhr.setRequestHeader(k, v);
			// Not the file's own type: it is in the query, and this one never
			// makes the server parse the body.
			xhr.setRequestHeader('Content-Type', 'application/octet-stream');
			xhr.send(ready);
		}
	);
	if (status !== 200) {
		throw await refusal(status, body, `The upload failed (${status}).`);
	}
	return JSON.parse(body) as SessionFile;
}

/** Take back an attachment that no message carries. */
export async function removeAttachment(sessionId: string, attachmentId: string): Promise<void> {
	if (!isBrowserHost()) throw notHere();
	const res = await ask(url(sessionId, attachmentId), { method: 'DELETE' });
	// Gone already is what was wanted.
	if (!res.ok && res.status !== 404) {
		throw await refusal(res.status, await res.text(), `It couldn't be removed (${res.status}).`);
	}
}

/** The file's bytes, whether attached or in the project. Rejects with a
 *  {@link SessionFileError} whose `code` is `gone` when it no longer exists. */
export async function readSessionFile(
	sessionId: string,
	file: SessionFile,
	signal?: AbortSignal
): Promise<Blob> {
	const type = blobType(file.mime);
	if (!isBrowserHost()) {
		if (file.attachmentId) throw notHere();
		const { bytes } = await fsRead(file.path);
		signal?.throwIfAborted();
		return new Blob([new Uint8Array(bytes)], { type });
	}
	const res = await ask(
		file.attachmentId ? url(sessionId, file.attachmentId) : fsDownloadUrl(file.path),
		{ signal }
	);
	if (res.status === 404) throw gone();
	if (!res.ok) {
		throw await refusal(res.status, await res.text(), `It couldn't be opened (${res.status}).`);
	}
	return (await res.blob()).slice(0, undefined, type);
}

async function ask(to: string, init: RequestInit): Promise<Response> {
	try {
		return await fetch(to, { ...init, headers: credentials(), credentials: 'same-origin' });
	} catch (e) {
		if (init.signal?.aborted) throw e;
		throw new SessionFileError('offline', NO_CONNECTION);
	}
}

/** A `blob:` address belongs to this app, so a page opened from one would run
 *  as the app: those are only ever text here. (An SVG is safe in an `<img>`,
 *  and nowhere else.) */
function blobType(mime: string): string {
	return /html|xml|javascript|ecmascript/i.test(mime) && mime !== 'image/svg+xml'
		? 'text/plain'
		: mime;
}

// ─── iPhone photos ───────────────────────────────────────────────────────────

const HEIC_BRANDS = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'];
/** Safari draws nothing on a canvas above 16.7 million pixels. */
const MAX_SIDE = 4096;

/** By content: iOS also names JPEGs `.HEIC`. */
async function isHeic(file: File): Promise<boolean> {
	const head = new Uint8Array(await file.slice(4, 12).arrayBuffer());
	const text = String.fromCharCode(...head);
	return text.startsWith('ftyp') && HEIC_BRANDS.includes(text.slice(4));
}

/** With the device's own decoder: the iPhones and Macs that make these files
 *  have one, and no other engine reads them. */
async function heicToJpeg(file: File): Promise<File> {
	const from = URL.createObjectURL(file);
	try {
		const img = new Image();
		img.src = from;
		await img.decode();
		const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
		const canvas = document.createElement('canvas');
		canvas.width = Math.round(img.naturalWidth * scale);
		canvas.height = Math.round(img.naturalHeight * scale);
		canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height);
		const jpeg = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.9));
		if (!jpeg) throw new Error('nothing drawn');
		const name = file.name.replace(/\.(heic|heif)$/i, '') || 'photo';
		return new File([jpeg], `${name}.jpg`, { type: 'image/jpeg' });
	} catch {
		throw new SessionFileError(
			'heic',
			"This device can't convert HEIC photos. Save it as a JPEG and attach that."
		);
	} finally {
		URL.revokeObjectURL(from);
	}
}
