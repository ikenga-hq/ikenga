// The desktop app's half of `session-files.ts`: commands instead of the
// server's routes, because the host is in the app itself.
import {
	fsRead,
	sessionAttach,
	sessionAttachmentRead,
	sessionAttachmentRemove,
} from '@/lib/tauri-cmd';
import type { SessionFile } from './files';
import { gone, SessionFileError } from './session-files';

/** From `session_<verb>: <code>: <sentence>`. */
function refusal(e: unknown): SessionFileError {
	const text = e instanceof Error ? e.message : String(e);
	const m = /^session_\w+: (\w+): ([\s\S]*)$/.exec(text);
	return new SessionFileError(m?.[1] ?? 'internal', m?.[2] ?? text);
}

const stopped = (signal: AbortSignal) =>
	signal.reason ?? new DOMException('Upload stopped', 'AbortError');

function base64(file: File, signal?: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		const abort = () => reader.abort();
		reader.onload = () => {
			// `data:<type>;base64,<data>`
			const url = String(reader.result);
			resolve(url.slice(url.indexOf(',') + 1));
		};
		reader.onerror = () => reject(new SessionFileError('unreadable', "This file can't be read."));
		reader.onabort = () => reject(signal && stopped(signal));
		reader.onloadend = () => signal?.removeEventListener('abort', abort);
		signal?.addEventListener('abort', abort, { once: true });
		reader.readAsDataURL(file);
	});
}

/** Goes from this window to this app, so it is over in a moment: progress is
 *  only its end. */
export async function upload(
	sessionId: string,
	file: File,
	opts: { onProgress?: (fraction: number) => void; signal?: AbortSignal }
): Promise<SessionFile> {
	const data = await base64(file, opts.signal);
	const kept = await sessionAttach(sessionId, file.name, file.type || null, data).catch((e) => {
		throw refusal(e);
	});
	if (opts.signal?.aborted) {
		if (kept.attachmentId) void remove(sessionId, kept.attachmentId).catch(() => {});
		throw stopped(opts.signal);
	}
	opts.onProgress?.(1);
	return kept;
}

export async function remove(sessionId: string, attachmentId: string): Promise<void> {
	await sessionAttachmentRemove(sessionId, attachmentId).catch((e) => {
		const why = refusal(e);
		// Gone already is what was wanted.
		if (why.code !== 'not_found') throw why;
	});
}

/** How the systems the app runs on say a file isn't there. */
const MISSING = /no such file|cannot find the|os error [23]\b/i;

export async function read(sessionId: string, file: SessionFile): Promise<BlobPart> {
	if (file.attachmentId) {
		return sessionAttachmentRead(sessionId, file.attachmentId).catch((e) => {
			const why = refusal(e);
			throw why.code === 'not_found' ? gone() : why;
		});
	}
	const { bytes } = await fsRead(file.path).catch((e) => {
		const why = refusal(e);
		throw MISSING.test(why.message) ? gone() : why;
	});
	return new Uint8Array(bytes);
}
