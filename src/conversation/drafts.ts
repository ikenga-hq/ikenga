// What a person is writing, for each conversation: the text and the files with
// it. Kept outside React, so switching conversation loses nothing and uploads
// go on; text and finished uploads are also kept on this device. A draft is
// never sent by itself (docs/chat/spec.md §9.4).
import { useSyncExternalStore } from 'react';

import { fsRead, fsStat } from '@/lib/tauri-cmd';
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, type SessionFile } from './files';
import { removeAttachment, uploadAttachment } from './session-files';

/** The draft of a conversation that doesn't exist yet. */
export const NEW = 'new';

export interface DraftFile {
	key: string;
	name: string;
	size: number;
	/** `held`: waits for the conversation to exist. */
	status: 'held' | 'uploading' | 'ready' | 'refused';
	/** 0 to 1, while uploading. */
	progress: number;
	/** Why it is refused. */
	reason: string | null;
	/** A picture to show, for a type the browser can draw. */
	preview: string | null;
	uploaded: SessionFile | null;
}

export interface Draft {
	text: string;
	files: DraftFile[];
	/** What just happened to the files, for a screen reader. */
	news: string;
}

const EMPTY: Draft = { text: '', files: [], news: '' };
/** The server drops an attachment nobody sent within a day. */
const KEEP_FILES_MS = 23 * 60 * 60 * 1000;
const PREVIEW = /^image\/(png|jpeg|gif|webp|avif)$/;

const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
const uploads = new Map<string, AbortController>();
/** Kept until the draft goes, to upload it again somewhere else. */
const sources = new Map<string, File>();
let count = 0;

const storageKey = (id: string) => `ikenga.conversation-draft.${id}`;

function load(id: string): Draft {
	try {
		const saved = JSON.parse(localStorage.getItem(storageKey(id)) ?? 'null');
		if (!saved || typeof saved.text !== 'string') return EMPTY;
		const fresh = Date.now() - saved.at < KEEP_FILES_MS && Array.isArray(saved.files);
		return { ...EMPTY, text: saved.text, files: fresh ? saved.files.map(asReady) : [] };
	} catch {
		return EMPTY;
	}
}

function save(id: string, draft: Draft): void {
	const files = draft.files.flatMap((f) => (f.uploaded ? [f.uploaded] : []));
	try {
		if (!draft.text && files.length === 0) localStorage.removeItem(storageKey(id));
		else {
			localStorage.setItem(
				storageKey(id),
				JSON.stringify({ text: draft.text, files, at: Date.now() })
			);
		}
	} catch {
		// Private window or full storage: the draft lives as long as the app.
	}
}

export function getDraft(id: string): Draft {
	let draft = drafts.get(id);
	if (!draft) {
		draft = load(id);
		drafts.set(id, draft);
	}
	return draft;
}

function set(id: string, change: Partial<Draft>): void {
	const draft = { ...getDraft(id), ...change };
	drafts.set(id, draft);
	save(id, draft);
	for (const listener of listeners) listener();
}

function setFile(id: string, key: string, change: Partial<DraftFile>, news?: string): void {
	const { files } = getDraft(id);
	if (!files.some((f) => f.key === key)) return;
	set(id, {
		files: files.map((f) => (f.key === key ? { ...f, ...change } : f)),
		...(news ? { news } : {}),
	});
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function useDraft(id: string): Draft {
	return useSyncExternalStore(subscribe, () => getDraft(id));
}

export function setDraftText(id: string, text: string): void {
	set(id, { text });
}

/** Add a file's `@path` to the message. The viewer's "Mention" uses it. */
export function mentionInDraft(id: string, path: string): void {
	const { text } = getDraft(id);
	set(id, { text: `${text}${text && !/\s$/.test(text) ? ' ' : ''}${mention(path)} ` });
}

/** How a path is written in a message. */
export function mention(path: string): string {
	return /\s/.test(path) ? `@"${path}"` : `@${path}`;
}

// ─── files ───────────────────────────────────────────────────────────────────

function asReady(file: SessionFile): DraftFile {
	return {
		key: `f${++count}`,
		name: file.name,
		size: file.size,
		status: 'ready',
		progress: 1,
		reason: null,
		preview: null,
		uploaded: file,
	};
}

const refused = (name: string, size: number, reason: string): DraftFile => ({
	key: `f${++count}`,
	name,
	size,
	status: 'refused',
	progress: 0,
	reason,
	preview: null,
	uploaded: null,
});

async function upload(id: string, sessionId: string, key: string): Promise<void> {
	const source = sources.get(key);
	if (!source) return;
	const abort = new AbortController();
	uploads.set(key, abort);
	setFile(id, key, { status: 'uploading', progress: 0, reason: null, uploaded: null });
	try {
		const uploaded = await uploadAttachment(sessionId, source, {
			signal: abort.signal,
			onProgress: (progress) => {
				if (!abort.signal.aborted) setFile(id, key, { progress });
			},
		});
		if (abort.signal.aborted) {
			// It was taken out just as it finished.
			if (uploaded.attachmentId) discard(sessionId, uploaded.attachmentId);
			return;
		}
		const { name, size } = uploaded;
		setFile(id, key, { status: 'ready', progress: 1, uploaded, name, size }, `${name} attached`);
	} catch (e) {
		if (abort.signal.aborted) return;
		const reason = (e instanceof Error && e.message) || 'Couldn’t be uploaded, so it won’t be sent';
		setFile(id, key, { status: 'refused', reason }, `${source.name}: ${reason}`);
	} finally {
		if (uploads.get(key) === abort) uploads.delete(key);
	}
}

function discard(sessionId: string, attachmentId: string): void {
	// If it fails, the server drops it after a day.
	removeAttachment(sessionId, attachmentId).catch(() => {});
}

/** Attach files. Without a session they wait for `uploadHeld`. */
export function addFiles(id: string, sessionId: string | null, files: File[]): void {
	if (files.length === 0) return;
	const draft = getDraft(id);
	let room = MAX_ATTACHMENTS - draft.files.filter((f) => f.status !== 'refused').length;
	const added: DraftFile[] = [];
	const bad: DraftFile[] = [];
	for (const file of files) {
		const name = file.name || 'pasted file';
		if (file.size > MAX_ATTACHMENT_BYTES) {
			bad.push(refused(name, file.size, 'Over 25 MB, so it won’t be sent'));
		} else if (room <= 0) {
			bad.push(
				refused(
					name,
					file.size,
					`Only ${MAX_ATTACHMENTS} files fit in one message, so it won’t be sent`
				)
			);
		} else {
			room -= 1;
			const key = `f${++count}`;
			sources.set(key, file);
			added.push({
				key,
				name,
				size: file.size,
				status: 'held',
				progress: 0,
				reason: null,
				preview: PREVIEW.test(file.type) ? URL.createObjectURL(file) : null,
				uploaded: null,
			});
		}
	}
	const news = [
		added.length && `${added.length} ${added.length === 1 ? 'file' : 'files'} added`,
		...bad.map((f) => `${f.name}: ${f.reason}`),
	];
	// A refused file goes first, where it is seen.
	set(id, { files: [...bad, ...draft.files, ...added], news: news.filter(Boolean).join('. ') });
	if (sessionId) for (const f of added) void upload(id, sessionId, f.key);
}

export function refuseFile(id: string, name: string, reason: string): void {
	const { files } = getDraft(id);
	set(id, { files: [refused(name, 0, reason), ...files], news: `${name}: ${reason}` });
}

/** Files dropped on the desktop app arrive as paths. */
export async function addPaths(
	id: string,
	sessionId: string | null,
	paths: string[]
): Promise<void> {
	for (const path of paths) {
		const name = path.split(/[\\/]/).pop() || path;
		try {
			const stat = await fsStat(path);
			if (stat.isDir) refuseFile(id, name, 'A folder can’t be attached');
			else if (stat.size > MAX_ATTACHMENT_BYTES) {
				refuseFile(id, name, 'Over 25 MB, so it won’t be sent');
			} else {
				const { bytes, mime } = await fsRead(path);
				addFiles(id, sessionId, [new File([new Uint8Array(bytes)], name, { type: mime })]);
			}
		} catch {
			refuseFile(id, name, 'Couldn’t be read. Try the Attach files button');
		}
	}
}

function forget(file: DraftFile): void {
	uploads.get(file.key)?.abort();
	uploads.delete(file.key);
	sources.delete(file.key);
	if (file.preview) URL.revokeObjectURL(file.preview);
}

export function removeFile(id: string, sessionId: string | null, key: string): void {
	const { files } = getDraft(id);
	const file = files.find((f) => f.key === key);
	if (!file) return;
	forget(file);
	const attachmentId = file.uploaded?.attachmentId;
	if (sessionId && attachmentId) discard(sessionId, attachmentId);
	set(id, { files: files.filter((f) => f.key !== key), news: `Removed ${file.name}` });
}

/** Upload what waited for the conversation to exist. `false`: one was refused. */
export async function uploadHeld(id: string, sessionId: string): Promise<boolean> {
	const held = getDraft(id).files.filter((f) => f.status === 'held');
	await Promise.all(held.map((f) => upload(id, sessionId, f.key)));
	const keys = new Set(held.map((f) => f.key));
	return !getDraft(id).files.some((f) => keys.has(f.key) && f.status === 'refused');
}

/** The conversation they were uploaded to is gone: they wait for the next. */
export function holdAgain(id: string): void {
	set(id, {
		files: getDraft(id).files.map((f) =>
			f.status === 'ready' && sources.has(f.key)
				? { ...f, status: 'held' as const, progress: 0, uploaded: null }
				: f
		),
	});
}

export const readyFiles = (draft: Draft): SessionFile[] =>
	draft.files.flatMap((f) => (f.status === 'ready' && f.uploaded ? [f.uploaded] : []));

/** Empty it: sent, or its conversation was deleted. */
export function clearDraft(id: string): void {
	for (const file of getDraft(id).files) forget(file);
	set(id, { text: '', files: [], news: '' });
}

/** Put back what the server didn't take, before anything written since. */
export function restoreDraft(id: string, text: string, files: SessionFile[]): void {
	const draft = getDraft(id);
	set(id, {
		text: [text, draft.text].filter(Boolean).join('\n\n'),
		files: [...files.map(asReady), ...draft.files],
	});
}
