// What can be shown of a file here, and how to get at it.

import { toast } from '@/lib/toast';
import { saveBlobAs } from '@/lib/transport/shims';
import { downloadWithFeedback } from '@/viewer/chrome/download-file';
import { MAX_ATTACHMENT_BYTES, type SessionFile } from './files';
import { readSessionFile, SessionFileError } from './session-files';
import { fileSize } from './text';

export type FileKind = 'image' | 'video' | 'audio' | 'document' | 'none';

const NAMES: Record<string, string> = {
	pdf: 'PDF',
	md: 'Markdown',
	html: 'Page',
	htm: 'Page',
	csv: 'CSV',
	json: 'JSON',
	docx: 'Word',
	doc: 'Word',
	xlsx: 'Excel',
	xls: 'Excel',
	pptx: 'PowerPoint',
	ppt: 'PowerPoint',
	txt: 'Text',
	jpg: 'JPEG',
	svg: 'Picture',
};

const extension = (f: SessionFile) => /\.([^./\\]+)$/.exec(f.name)?.[1].toLowerCase() ?? '';

/** The type and size, for people: "PDF, 412 KB". */
export function describeFile(f: SessionFile): string {
	const ext = extension(f);
	const type = NAMES[ext] ?? (ext ? ext.toUpperCase() : 'File');
	// A picture the engine only looked at comes without its size.
	return f.size > 0 ? `${type}, ${fileSize(f.size)}` : type;
}

/** Why it can't be shown, or `null`. Same reasons as the viewer's own. */
export function whyNotShown(f: SessionFile): string | null {
	if (f.size > MAX_ATTACHMENT_BYTES) {
		return `Too large to preview. The limit is ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`;
	}
	const ext = extension(f);
	if (/^(heic|heif|tiff?)$/.test(ext)) return 'This kind of picture can’t be previewed here.';
	if (/^pptx?$/.test(ext)) return 'PowerPoint files can’t be previewed here.';
	if (/^(doc|odt)$/.test(ext)) return 'This kind of document can’t be previewed here.';
	const known =
		/^(image|video|audio|text)\//.test(f.mime) ||
		/^application\/(pdf|json|xml|yaml|toml|x-yaml)$/.test(f.mime) ||
		/^(pdf|docx|xlsx?|csv|tsv|json|jsonl|json5|md|mdx|html?|pen|txt|log|ya?ml|toml)$/.test(ext);
	return known ? null : 'This kind of file can’t be previewed here.';
}

export function kindOf(f: SessionFile): FileKind {
	if (whyNotShown(f)) return 'none';
	const kind = f.mime.split('/')[0];
	return kind === 'image' || kind === 'video' || kind === 'audio' ? kind : 'document';
}

function isGone(e: unknown): boolean {
	const { code, message } = (e ?? {}) as { code?: unknown; message?: unknown };
	return code === 'gone' || message === 'gone' || e === 'gone';
}

/** What to say of a file that couldn't be read. */
export function whyFailed(e: unknown, f: SessionFile): string {
	if (isGone(e)) {
		// For a project file the server doesn't say which: a folder it may not
		// read looks the same as a file that isn't there.
		return f.attachmentId
			? 'No longer there.'
			: 'Not found. It was moved or deleted, or Ikenga can’t read its folder.';
	}
	return e instanceof SessionFileError ? e.message : 'It couldn’t be loaded.';
}

export async function downloadSessionFile(sessionId: string, f: SessionFile): Promise<void> {
	if (f.attachmentId === null) {
		await downloadWithFeedback(f.path);
		return;
	}
	try {
		saveBlobAs(await readSessionFile(sessionId, f), f.name);
	} catch (e) {
		const why = isGone(e) ? 'it no longer exists' : e instanceof Error ? e.message : String(e);
		toast({ label: `Couldn’t download ${f.name}: ${why}`, variant: 'error' });
	}
}

// ─── bytes, shared by every place that draws the same file ───────────────────

const KEEP_BYTES = 80 * 1024 * 1024;
const KEEP_MS = 60_000;
const held = new Map<string, { blob: Promise<Blob>; at: number; size: number }>();

/** The file's bytes, kept for a minute: rows come and go as someone scrolls. */
export function fileBytes(sessionId: string, f: SessionFile): Promise<Blob> {
	const key = `${sessionId}\n${f.attachmentId ?? ''}\n${f.path}\n${f.size}`;
	const now = Date.now();
	const known = held.get(key);
	if (known && now - known.at < KEEP_MS) return known.blob;
	const blob = readSessionFile(sessionId, f);
	const entry = { blob, at: now, size: f.size };
	held.delete(key);
	held.set(key, entry);
	blob.then(
		(b) => {
			entry.size = b.size;
			let total = 0;
			for (const e of held.values()) total += e.size;
			for (const [k, e] of held) {
				if (total <= KEEP_BYTES && now - e.at < KEEP_MS) break;
				if (e === entry) break;
				held.delete(k);
				total -= e.size;
			}
		},
		() => {
			if (held.get(key) === entry) held.delete(key);
		}
	);
	return blob;
}
