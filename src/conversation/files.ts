// Files in a conversation (docs/chat/spec.md §6.6).

/** A file the engine made or changed, or one a person attached. */
export interface SessionFile {
	/** An attachment's id; `null` for a file in the project. */
	attachmentId: string | null;
	/** Absolute, on the server. */
	path: string;
	name: string;
	mime: string;
	size: number;
}

/** Why a conversation can't be followed. `gone` and `refused` are final. */
export type ConnectionProblem =
	| { kind: 'reconnecting'; attempt: number; retryInMs: number }
	| { kind: 'offline' }
	| { kind: 'gone' }
	| { kind: 'refused'; message: string };

/** The largest attachment. The server enforces it (`session_host::files`). */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;
