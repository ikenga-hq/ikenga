// Placeholder: docs/chat/build.md says who builds it. Files of a conversation:
// uploading, taking back and reading them (docs/chat/spec.md §6.6). The desktop
// app's half is built (`session-files-desktop.ts`); the server's is not.
import { isTauri } from '@/lib/transport';
import type { SessionFile } from './files';

const desktop = () => import('./session-files-desktop');

/** Upload one file. HEIC becomes JPEG first. Rejects with a sentence to show. */
export async function uploadAttachment(
	sessionId: string,
	file: File,
	opts?: { onProgress?: (fraction: number) => void; signal?: AbortSignal }
): Promise<SessionFile> {
	if (isTauri()) return (await desktop()).uploadAttachment(sessionId, file, opts);
	throw new Error('Attaching files is not built yet.');
}

/** Take back an attachment that no message carries. */
export async function removeAttachment(sessionId: string, attachmentId: string): Promise<void> {
	if (isTauri()) return (await desktop()).removeAttachment(sessionId, attachmentId);
	throw new Error('Attaching files is not built yet.');
}

/** The file's bytes, whether attached or in the project. Rejects with
 *  `gone` when it no longer exists. */
export async function readSessionFile(
	sessionId: string,
	file: SessionFile,
	signal?: AbortSignal
): Promise<Blob> {
	if (isTauri()) return (await desktop()).readSessionFile(sessionId, file, signal);
	throw new Error('Reading files is not built yet.');
}
