// The rows of the list of past sessions. Pure.

import { duration, exactText } from '@/conversation/text';
import { projectIdForCwd, type ProjectFolders } from '@/lib/paths/project-root';
import { pathKey } from '@/lib/paths/spelling';
import type { PastSession } from '@/lib/tauri-cmd';
import type { SessionRow } from '@/lib/transport/chat-client';
import { placeOf } from '@/shell/replay/place';

export interface Item {
	key: string;
	name: string;
	/** As it is shown. */
	folder: string;
	/** As this computer opens it. `null`: it can't from here. */
	path: string | null;
	project: string | null;
	engine: string;
	/** `''`: in WSL, and nobody said in which distribution. */
	wsl: string | null;
	/** ms */
	began: number | null;
	ended: number;
	cost: number | null;
	of: { record: PastSession } | { conversation: SessionRow };
}

const ms = (t: string | null | undefined): number | null => {
	const n = Date.parse(t ?? '');
	return Number.isFinite(n) ? n : null;
};

/** The person's home folder is `~`. */
export function shortFolder(folder: string, home: string | null): string {
	const linux = /^\/home\/[^/]+(?=\/|$)/.exec(folder)?.[0];
	for (const h of [home, linux]) {
		if (h && (folder === h || folder.startsWith(`${h}/`) || folder.startsWith(`${h}\\`))) {
			return `~${folder.slice(h.length)}`;
		}
	}
	return folder;
}

export function itemOfRecord(
	record: PastSession,
	projects: readonly ProjectFolders[],
	home: string | null
): Item {
	const { folder, wsl } = record;
	const roots = projects.flatMap((p) => [...p.roots]);
	const path = folder && wsl ? placeOf(folder, { cwd: folder, wsl, roots }).path : folder;
	const where = folder ? shortFolder(folder, wsl ? null : home) : '';
	return {
		key: record.session,
		name: record.name
			? exactText(record.name)
			: where
				? `Session in ${exactText(where)}`
				: 'A session',
		folder: exactText(where),
		path,
		project: path ? projectIdForCwd(pathKey(path), keyed(projects)) : null,
		engine: 'claude-code',
		wsl: wsl ? (wsl.distro ?? '') : null,
		began: ms(record.began),
		ended: ms(record.ended) ?? 0,
		cost: record.cost,
		of: { record },
	};
}

/** At work, it is no past one. */
export const isOver = (c: SessionRow): boolean =>
	!['starting', 'running', 'needs_you', 'in_terminal'].includes(c.state);

export function itemOfConversation(
	conversation: SessionRow,
	title: string,
	projects: readonly ProjectFolders[],
	home: string | null
): Item {
	const { cwd } = conversation;
	return {
		key: conversation.id,
		name: title,
		folder: exactText(shortFolder(cwd, home)),
		path: cwd,
		project: conversation.project_id ?? projectIdForCwd(pathKey(cwd), keyed(projects)),
		engine: conversation.engine_id,
		wsl: null,
		began: ms(conversation.started_at),
		ended: ms(conversation.last_seen_at) ?? ms(conversation.started_at) ?? 0,
		cost: null,
		of: { conversation },
	};
}

const keyed = (all: readonly ProjectFolders[]) =>
	all.map((p) => ({ id: p.id, roots: p.roots.map(pathKey) }));

/** Every word of `text` in the name or the folder. */
export function found(items: readonly Item[], text: string): readonly Item[] {
	const words = text.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return items;
	return items.filter((i) => {
		const all = `${i.name}\n${i.folder}`.toLowerCase();
		return words.every((w) => all.includes(w));
	});
}

export const newestFirst = (items: readonly Item[]): Item[] =>
	[...items].sort((a, b) => b.ended - a.ended || a.key.localeCompare(b.key));

/** `Today`, `Yesterday`, `Friday, 26 December`. */
export function dayWords(at: number, now: number): string {
	if (at === 0) return 'No date';
	const midnight = (t: number) => new Date(t).setHours(0, 0, 0, 0);
	const days = Math.round((midnight(now) - midnight(at)) / 86_400_000);
	if (days === 0) return 'Today';
	if (days === 1) return 'Yesterday';
	const d = new Date(at);
	return d.toLocaleDateString(undefined, {
		weekday: 'long',
		day: 'numeric',
		month: 'long',
		...(d.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' }),
	});
}

/** From its beginning to its end. One that was gone on with later says so. */
export function longWords(i: Pick<Item, 'began' | 'ended'>): string {
	if (i.began === null || i.ended <= i.began) return '';
	const seconds = (i.ended - i.began) / 1000;
	const days = Math.round(seconds / 86_400);
	return seconds < 86_400
		? duration(seconds * 1000)
		: `over ${days} ${days === 1 ? 'day' : 'days'}`;
}

export type Line = { day: string; key: string } | { item: Item; key: string; n: number };

/** The items with a line before each day. */
export function linesOf(items: readonly Item[], now: number): Line[] {
	const lines: Line[] = [];
	let day = '';
	items.forEach((item, n) => {
		const its = dayWords(item.ended, now);
		if (its !== day) lines.push({ day: its, key: `day ${its}` });
		day = its;
		lines.push({ item, key: item.key, n });
	});
	return lines;
}
