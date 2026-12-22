// Files of a conversation in the desktop app, whose host is in the app
// itself: commands instead of the server's routes (docs/chat/spec.md §6.6).
import {
	fsRead,
	sessionAttach,
	sessionAttachmentRead,
	sessionAttachmentRemove,
} from '@/lib/tauri-cmd';
import { MAX_ATTACHMENT_BYTES, type SessionFile } from './files';

/** `session_<verb>: <code>: <sentence>`. */
function refusal(e: unknown): { code: string | null; message: string } {
	const text = e instanceof Error ? e.message : String(e);
	const m = /^session_\w+: (\w+): ([\s\S]*)$/.exec(text);
	return m ? { code: m[1]!, message: m[2]! } : { code: null, message: text };
}

function base64(file: File, signal?: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		const abort = () => reader.abort();
		reader.onload = () => {
			// `data:<type>;base64,<data>`
			const url = String(reader.result);
			resolve(url.slice(url.indexOf(',') + 1));
		};
		reader.onerror = () => reject(new Error("This file couldn't be read."));
		reader.onabort = () => reject(stopped());
		reader.onloadend = () => signal?.removeEventListener('abort', abort);
		signal?.addEventListener('abort', abort);
		reader.readAsDataURL(file);
	});
}

const stopped = () => new DOMException('The upload was stopped.', 'AbortError');

/** Goes from this window to this app, so it is over in a moment: progress is
 *  only its end. */
export async function uploadAttachment(
	sessionId: string,
	file: File,
	opts: { onProgress?: (fraction: number) => void; signal?: AbortSignal } = {}
): Promise<SessionFile> {
	if (opts.signal?.aborted) throw stopped();
	if (file.size > MAX_ATTACHMENT_BYTES) {
		throw new Error(`Files can be up to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
	}
	const data = await base64(file, opts.signal);
	let kept: SessionFile;
	try {
		kept = await sessionAttach(sessionId, file.name, file.type || null, data);
	} catch (e) {
		throw new Error(refusal(e).message);
	}
	if (opts.signal?.aborted) {
		if (kept.attachmentId) void removeAttachment(sessionId, kept.attachmentId).catch(() => {});
		throw stopped();
	}
	opts.onProgress?.(1);
	return kept;
}

export async function removeAttachment(sessionId: string, attachmentId: string): Promise<void> {
	try {
		await sessionAttachmentRemove(sessionId, attachmentId);
	} catch (e) {
		throw new Error(refusal(e).message);
	}
}

/** Rejects with `gone` when the file no longer exists. */
export async function readSessionFile(
	sessionId: string,
	file: SessionFile,
	signal?: AbortSignal
): Promise<Blob> {
	const bytes = file.attachmentId
		? await sessionAttachmentRead(sessionId, file.attachmentId).catch((e) => {
				const { code, message } = refusal(e);
				throw new Error(code === 'not_found' ? 'gone' : message);
			})
		: await fsRead(file.path).then(
				(r) => new Uint8Array(r.bytes),
				(e) => {
					const { message } = refusal(e);
					throw new Error(MISSING.test(message) ? 'gone' : message);
				}
			);
	signal?.throwIfAborted();
	return new Blob([bytes], { type: file.mime });
}

/** How the file commands and the systems they run on say it isn't there. */
const MISSING = /no such file|not found|does not exist|os error [23]\b|cannot find the/i;
