// Placeholder: docs/chat/build.md says who builds it. Files of a conversation:
// uploading, taking back and reading them (docs/chat/spec.md §6.6).
import type { SessionFile } from './files';

/** Upload one file. HEIC becomes JPEG first. Rejects with a sentence to show. */
export function uploadAttachment(
	_sessionId: string,
	_file: File,
	_opts?: { onProgress?: (fraction: number) => void; signal?: AbortSignal }
): Promise<SessionFile> {
	return Promise.reject(new Error('Attaching files is not built yet.'));
}

/** Take back an attachment that no message carries. */
export function removeAttachment(_sessionId: string, _attachmentId: string): Promise<void> {
	return Promise.reject(new Error('Attaching files is not built yet.'));
}

/** The file's bytes, whether attached or in the project. Rejects with
 *  `gone` when it no longer exists. */
export function readSessionFile(
	_sessionId: string,
	_file: SessionFile,
	_signal?: AbortSignal
): Promise<Blob> {
	return Promise.reject(new Error('Reading files is not built yet.'));
}
