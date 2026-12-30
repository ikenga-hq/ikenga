// The words every work list shares: who, when, and what went wrong.

import { formatRelativeTime } from '@/lib/relative-time';

export const isPerson = (by: string | null | undefined) => by?.trim().toLowerCase() === 'you';

/** "you", "@lead", or `null` when the writer didn't say. */
export function writerName(by: string | null | undefined): string | null {
	const name = by?.trim();
	if (!name) return null;
	return isPerson(name) ? 'you' : name;
}

export function errorText(e: unknown): string {
	const text = e instanceof Error ? e.message : String(e);
	if (text.includes('file_online_only:')) {
		return 'It isn’t on this computer. Open the file once to download it.';
	}
	if (text.includes('file_in_use:')) return 'Another program is using it.';
	// What a browser says when nothing answered at all.
	return /failed to fetch|networkerror|load failed/i.test(text)
		? 'Ikenga’s local service didn’t answer.'
		: text;
}

/** "Today, 12:10", "Yesterday, 09:30", "4 Dec, 16:00". */
export function dayAndTime(at: number, now: number): string {
	const d = new Date(at);
	const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
	const days = Math.round((midnight(at) - midnight(now)) / 86_400_000);
	const day =
		days === 0
			? 'Today'
			: days === 1
				? 'Tomorrow'
				: days === -1
					? 'Yesterday'
					: days > 1 && days < 7
						? d.toLocaleDateString(undefined, { weekday: 'long' })
						: d.toLocaleDateString(undefined, {
								day: 'numeric',
								month: 'short',
								...(d.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' }),
							});
	return `${day}, ${time}`;
}

/** The same inside a sentence: "today, 12:10". */
export const onDay = (at: number, now: number) =>
	dayAndTime(at, now).replace(/^(Today|Tomorrow|Yesterday)/, (d) => d.toLowerCase());

const midnight = (at: number) => new Date(at).setHours(0, 0, 0, 0);

export const ago = (at: number, now: number) => formatRelativeTime(at, now);

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function sizeText(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const kb = bytes / 1024;
	return kb < 1024 ? `${Math.round(kb)} KB` : `${(kb / 1024).toFixed(1)} MB`;
}
