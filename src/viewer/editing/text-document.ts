// Pure text-document helpers for the shared editing surface (plans/file-editing
// Shape 1, 2 and 5). No React, no I/O — unit-tested in text-document.test.ts.
//
// Why a decode/encode pair instead of a bare TextDecoder: CodeMirror hands back
// LF-only text, and the old renderers decoded with `fatal: false` and let the
// decoder strip a BOM. A save through that path silently rewrote CRLF files to
// LF, dropped the BOM, and turned any non-UTF-8 byte into U+FFFD on disk. Here
// the editor always works on LF text, and `encodeForSave` puts the file's own
// line ending and BOM back; files that are not clean UTF-8 never reach the
// editor at all.

/** Files above this size open read-only (Shape 5). Same on desktop and in a
 *  browser. 2 MiB is well under the daemon's RPC body limit even with JSON
 *  escaping, and keeps CodeMirror responsive. */
export const MAX_EDITABLE_BYTES = 2 * 1024 * 1024;

/** What a save expects where no file is (`fsWriteText`). */
export const NO_FILE = '-';

export type Eol = '\n' | '\r\n';

export interface DocumentMeta {
	eol: Eol;
	bom: boolean;
}

export type DecodedDocument =
	| { ok: true; text: string; meta: DocumentMeta; size: number }
	| { ok: false; reason: string; size: number };

const BOM = '﻿';

/** Human size for messages: "512 B", "1.4 KB", "3.2 MB". */
export function formatBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** The bytes as text and back again without a change: BOM and line endings too.
 *  Throws when they aren't UTF-8. */
export const exactText = (bytes: number[] | Uint8Array): string =>
	new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(toU8(bytes));

/** UTF-16, told by its first two bytes: what Notepad once called "Unicode", and
 *  what `>` writes in Windows PowerShell. */
function utf16Of(u8: Uint8Array): 'utf-16le' | 'utf-16be' | null {
	if (u8[0] === 0xff && u8[1] === 0xfe) return 'utf-16le';
	return u8[0] === 0xfe && u8[1] === 0xff ? 'utf-16be' : null;
}

/** Bytes that are no text, whatever the file's name says. */
export function looksBinary(bytes: number[] | Uint8Array): boolean {
	const u8 = toU8(bytes);
	return utf16Of(u8) === null && u8.indexOf(0) !== -1;
}

/** Lossy decode for *viewing* only — never for a buffer that will be saved. Text that
 *  isn't UTF-8 is most likely what Windows wrote before it (Excel still does): read as
 *  UTF-8 it would have `�` for every `ü`. One broken sign among good ones is only that. */
export function decodeForView(bytes: number[] | Uint8Array): string {
	const u8 = toU8(bytes);
	const text = new TextDecoder(utf16Of(u8) ?? 'utf-8', { fatal: false }).decode(u8);
	if (utf16Of(u8) || !text.includes('\uFFFD')) return text;
	let broken = 0;
	let good = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c === 0xfffd) broken++;
		else if (c > 0x7f) good++;
	}
	return broken > good ? new TextDecoder('windows-1252').decode(u8) : text;
}

/** Why a file that is no text can't be edited; the viewer goes by it as well. */
export const BINARY = 'This file looks binary, so it opens read-only.';

/**
 * Decode file bytes for editing. Refuses (with a reason the UI shows) when the
 * file is too large, contains a NUL byte (binary), or is not valid UTF-8 —
 * editing any of those would corrupt the file on save.
 */
export function decodeForEdit(
	bytes: number[] | Uint8Array,
	maxBytes: number = MAX_EDITABLE_BYTES
): DecodedDocument {
	const u8 = toU8(bytes);
	const size = u8.byteLength;
	if (size > maxBytes) {
		return {
			ok: false,
			size,
			reason: `This file is ${formatBytes(size)}, too large to edit here (limit ${formatBytes(maxBytes)}).`,
		};
	}
	if (utf16Of(u8)) {
		return {
			ok: false,
			size,
			reason: 'This file is UTF-16 text. Only UTF-8 can be edited here, so it opens read-only.',
		};
	}
	if (looksBinary(u8)) return { ok: false, size, reason: BINARY };
	let raw: string;
	try {
		raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(u8);
	} catch {
		return {
			ok: false,
			size,
			reason: 'This file is not valid UTF-8, so it opens read-only to avoid corrupting it.',
		};
	}
	const bom = raw.startsWith(BOM);
	if (bom) raw = raw.slice(1);
	const eol = dominantEol(raw);
	const text = raw.includes('\r\n') ? raw.replace(/\r\n/g, '\n') : raw;
	return { ok: true, text, meta: { eol, bom }, size };
}

/** What bytes read *after* the editor opened (watcher reload, save re-read,
 *  Load theirs) mean for the buffer. */
export type Reread =
	/** Same text as the buffer's base (e.g. our own write). `meta` is the
	 *  file's current line ending and BOM. */
	| { kind: 'unchanged'; meta: DocumentMeta }
	/** Different, editable text. */
	| { kind: 'changed'; text: string; meta: DocumentMeta }
	/** Bytes the editor must not take: not UTF-8, binary, or too large.
	 *  `viewText` is a lossy decode for *display only*. */
	| { kind: 'refused'; reason: string; viewText: string };

/**
 * Classify a re-read of the file against the buffer's base. Text only ever
 * reaches the edit buffer (or becomes the save base) through `decodeForEdit`;
 * anything it refuses comes back as `refused`, never as lossy text — a lossy
 * decode saved back would turn every invalid byte into U+FFFD on disk.
 *
 * The size limit is skipped when the text equals the base: that is our own
 * save of a buffer that grew past the limit, not a new file to load.
 */
export function classifyReread(
	bytes: number[] | Uint8Array,
	base: string,
	maxBytes: number = MAX_EDITABLE_BYTES
): Reread {
	const u8 = toU8(bytes);
	const dec = decodeForEdit(u8, Number.POSITIVE_INFINITY);
	if (!dec.ok) return { kind: 'refused', reason: dec.reason, viewText: decodeForView(u8) };
	if (!isConflict(base, dec.text)) return { kind: 'unchanged', meta: dec.meta };
	const limited = decodeForEdit(u8, maxBytes);
	if (!limited.ok) return { kind: 'refused', reason: limited.reason, viewText: dec.text };
	return { kind: 'changed', text: dec.text, meta: dec.meta };
}

/** Re-apply the file's line ending and BOM to LF editor text. */
export function encodeForSave(text: string, meta: DocumentMeta): string {
	const body = meta.eol === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : text;
	return meta.bom ? BOM + body : body;
}

/** Normalise any decoded text the way `decodeForEdit` does (BOM off, CRLF →
 *  LF) so a re-read can be compared with the editor's base. */
export function normaliseText(raw: string): string {
	const s = raw.startsWith(BOM) ? raw.slice(1) : raw;
	return s.includes('\r\n') ? s.replace(/\r\n/g, '\n') : s;
}

/** True when the on-disk text no longer matches what the editor's buffer is
 *  based on. A plain string compare: exact, and needs no `crypto.subtle`
 *  (absent on plain-http daemon origins).
 *
 *  There is deliberately no "our own last write" exception: a save adopts
 *  what it wrote as the base, so our own write already equals `base`, and a
 *  remembered last write goes stale as soon as the base is taken from disk —
 *  a file reverted to it would then be overwritten without asking (F3). */
export function isConflict(base: string, disk: string): boolean {
	return disk !== base;
}

function dominantEol(text: string): Eol {
	let crlf = 0;
	let lf = 0;
	for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
		if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
		else lf++;
	}
	return crlf > lf ? '\r\n' : '\n';
}

function toU8(bytes: number[] | Uint8Array): Uint8Array {
	return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}
