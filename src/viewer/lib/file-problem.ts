// Why a file can't be shown, told from what the host said. The words the host puts
// before the system's own text are `why` and `ONLINE_ONLY` in
// `src-tauri/src/server/shared/fs.rs`.

import { fetchAllowed, fsStat } from '@/lib/tauri-cmd';
import { currentShare } from '@/lib/transport';
import { isPreviewTooLarge, previewTooLargeSize } from './preview-cap';

export type ProblemKind =
	| 'too-large'
	/** OneDrive, iCloud: only its name is on this computer. */
	| 'online-only'
	/** The sync service was asked for it and didn't bring it. */
	| 'cloud-away'
	| 'in-use'
	| 'denied'
	| 'drive-away'
	/** Behind a link to another computer, which isn't followed. */
	| 'link-away'
	| 'gone'
	/** Nothing answered at all. */
	| 'no-answer'
	| 'empty'
	| 'not-text'
	| 'locked'
	/** Read, and not what its name says. */
	| 'broken'
	| 'other';

export interface FileProblem {
	kind: ProblemKind;
	size?: number;
	/** `Z:\`, where the drive isn't there. */
	drive?: string;
	/** Where such a link leads. */
	to?: string;
	/** What the system said, for a report. */
	detail?: string;
}

const textOf = (e: unknown): string => {
	if (typeof e === 'string') return e;
	const message = (e as { message?: unknown } | null)?.message;
	return typeof message === 'string' ? message : String(e);
};

export function problemOf(e: unknown): FileProblem {
	const text = textOf(e);
	const detail = withoutPaths(text);
	if (isPreviewTooLarge(e)) return { kind: 'too-large', size: previewTooLargeSize(e) ?? undefined };
	const online = /file_online_only:\s*(\d+)/.exec(text);
	if (online) return { kind: 'online-only', size: Number(online[1]) };
	const drive = /drive_away: (?:(\S+?): )?/.exec(text);
	// A member of a shared project isn't told where the owner keeps it.
	if (drive) {
		return { kind: 'drive-away', drive: currentShare() ? undefined : drive[1], detail };
	}
	// `stays` in `src-tauri/src/path_allow.rs`.
	const link = /This is a link to another computer \(`([^`]*)`\)/.exec(text);
	if (link) return { kind: 'link-away', to: currentShare() ? undefined : link[1] };
	if (text.includes('cloud_away:')) return { kind: 'cloud-away', detail };
	if (text.includes('file_in_use:')) return { kind: 'in-use', detail };
	if (text.includes('file_denied:')) return { kind: 'denied', detail };
	if (/os error [23]\b|does not exist|not_found: no such file/i.test(text)) {
		return { kind: 'gone', detail };
	}
	if (/failed to fetch|networkerror|load failed|network request failed/i.test(text)) {
		return { kind: 'no-answer', detail };
	}
	return { kind: 'other', detail };
}

/** In a shared project the owner's folders are not for the reader. */
function withoutPaths(text: string): string {
	if (currentShare() === null) return text;
	return text.replace(/(?:\b[A-Za-z]:|~)?(?:[\\/][^\s\\/'":,;()]+)+[\\/]?/g, '…');
}

/** For what is not read here but opened by its address: refuses as `fsRead` does. */
export async function refuseOnlineOnly(path: string): Promise<void> {
	if (fetchAllowed(path)) return;
	// No answer to this is no reason: opening it says what is the matter.
	const stat = await fsStat(path).catch(() => null);
	if (stat?.onlineOnly) throw new Error(`file_online_only: ${stat.size}`);
}
