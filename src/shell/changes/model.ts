// What the Changes tab and the sidebar's "Changed" say about a work tree.
// Pure: the host's view in, groups and words out.

import type {
	ChangedFile,
	ChangeItem,
	ChangePart,
	ChangesView,
	ChangeWho,
	CommitProgress,
	CommitRequest,
} from '@/lib/tauri-cmd';

/** One file under the one who changed it. A file two sessions changed is in
 *  both groups, each with its own parts. */
export interface Row {
	key: string;
	file: ChangedFile;
	/** Only these parts; `null` for the whole file. */
	parts: ChangePart[] | null;
	tick: ChangedFile['tick'];
	/** "+9 −3", "new, +18", "binary". */
	fact: string;
}

export interface Group {
	/** The sessions' ids, or '' for "Not known". */
	key: string;
	who: ChangeWho[];
	rows: Row[];
}

const whoKey = (who: readonly ChangeWho[]) => who.map((w) => w.id).join('+');

const counts = (added: number, removed: number) =>
	[added > 0 && `+${added}`, removed > 0 && `−${removed}`].filter(Boolean).join(' ');

function factOf(file: ChangedFile, parts: ChangePart[] | null): string {
	if (file.kind === 'submodule') return 'submodule';
	if (file.kind === 'repository') return 'another git project';
	if (file.kind === 'conflict') return 'conflict';
	if (file.lock === 'changing') return 'being written';
	if (file.lock === 'held') return 'in use';
	if (file.lock === 'link') return 'link';
	const of = parts ?? file.parts;
	const lines = file.opaque
		? file.opaque
		: counts(
				of.reduce((n, p) => n + p.newLines, 0),
				of.reduce((n, p) => n + p.oldLines, 0)
			);
	const word = file.kind === 'edited' ? '' : file.kind;
	const mode = of.some((p) => p.kind === 'mode') ? 'permission' : '';
	return [word, lines, mode].filter(Boolean).join(', ') || 'changed';
}

function tickOf(file: ChangedFile, parts: ChangePart[] | null): Row['tick'] {
	if (!parts || !file.byPart) return file.tick;
	const on = parts.filter((p) => p.ticked).length;
	return on === 0 ? 'out' : on === parts.length ? 'in' : 'part';
}

function split(file: ChangedFile): { who: ChangeWho[]; parts: ChangePart[] | null }[] {
	const by = new Map<string, { who: ChangeWho[]; parts: ChangePart[] }>();
	for (const p of file.parts) {
		const key = whoKey(p.who);
		const g = by.get(key) ?? { who: p.who, parts: [] };
		g.parts.push(p);
		by.set(key, g);
	}
	const all = [...by.values()];
	if (all.length === 0) return [{ who: [], parts: null }];
	if (all.length === 1) return [{ who: all[0]!.who, parts: null }];
	if (file.byPart) return all;
	// It can only be handled whole, so it has one row. One unknown part makes
	// the whole not known.
	if (by.has('')) return [{ who: [], parts: null }];
	const everyone = new Map(all.flatMap((g) => g.who).map((w) => [w.id, w]));
	return [{ who: [...everyone.values()], parts: null }];
}

/** Named groups first, by `nameOf`; what nobody reported comes last. */
export function groupsOf(
	files: readonly ChangedFile[],
	nameOf: (who: readonly ChangeWho[]) => string
): Group[] {
	const groups = new Map<string, Group>();
	for (const file of files) {
		for (const { who, parts } of split(file)) {
			const key = whoKey(who);
			const g = groups.get(key) ?? { key, who, rows: [] };
			g.rows.push({
				key: `${key}:${file.path}`,
				file,
				parts,
				tick: tickOf(file, parts),
				fact: factOf(file, parts),
			});
			groups.set(key, g);
		}
	}
	return [...groups.values()].sort((a, b) => {
		if (!a.key || !b.key) return a.key ? -1 : b.key ? 1 : 0;
		return nameOf(a.who).localeCompare(nameOf(b.who)) || a.key.localeCompare(b.key);
	});
}

/** Where the host can read changes and not make any. */
export const LOOK_ONLY =
	'On Windows, Ikenga can only show changes for now. To stage, commit or revert, use git in a terminal.';

/** Where the host can do all but commit. */
export const NO_COMMIT =
	'On Windows, commit in a terminal for now. “git commit” there takes what’s ticked here.';

/** A hook that prints nothing for so long may be waiting for the person. */
export const QUIET_S = 20;
export const QUIET =
	'Nothing printed for a while. A program may be asking something in a window of its own.';

/** Why a file can't be ticked or reverted here. */
export function lockWords(file: ChangedFile): string | null {
	switch (file.lock) {
		case 'filter':
			return 'Goes through a git filter, such as LFS. Stage or revert it in a terminal.';
		case 'submodule':
			return 'A submodule. Change it in a terminal.';
		case 'repository':
			return 'Another git project inside this one. Open it as its own project.';
		case 'conflict':
			return 'Has conflicts. Resolve them in a terminal.';
		case 'changing':
			return 'Still being written. It can be ticked or reverted once that stops.';
		case 'held':
			return 'Open in another program, which lets nothing else read it. Close it there to see its lines.';
		case 'link':
			return 'A link. Stage or revert it in a terminal.';
		case 'name':
			return 'Its name can’t be handled here.';
		default:
			return null;
	}
}

/** A staged submodule can still be taken out of the commit. */
export const canTick = (file: ChangedFile) =>
	!file.lock || (file.kind === 'submodule' && file.tick !== 'out');

export const itemOf = ({ file, parts }: Pick<Row, 'file' | 'parts'>): ChangeItem => ({
	path: file.path,
	seen: file.seen,
	...(parts && file.byPart ? { parts: parts.map((p) => p.id) } : {}),
});

/** The items of several rows, one per file. */
export function itemsOf(rows: readonly Row[]): ChangeItem[] {
	const by = new Map<string, ChangeItem>();
	for (const row of rows) {
		const item = itemOf(row);
		const had = by.get(item.path);
		by.set(
			item.path,
			had?.parts && item.parts ? { ...item, parts: [...had.parts, ...item.parts] } : item
		);
	}
	return [...by.values()];
}

export const tickedFiles = (view: ChangesView) => view.files.filter((f) => f.tick !== 'out');

export const requestOf = (view: ChangesView, message: string): CommitRequest => ({
	message,
	head: view.head,
	branch: view.branch,
	staged: view.staged,
	files: tickedFiles(view).map((f) => ({ path: f.path, seen: f.seen })),
});

export const filesWord = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;

export function summary(view: ChangesView): string {
	const n = view.files.length;
	if (n === 0) return 'No files changed';
	const inNext = tickedFiles(view).length;
	return `${filesWord(n)} changed${inNext ? `, ${inNext} in the next commit` : ''}`;
}

/** "Lines 3 to 4". */
export function partName(p: ChangePart): string {
	if (p.kind === 'mode') return 'Permission to run it';
	if (p.newLines === 0) {
		const n = p.oldLines;
		const where = p.newStart === 0 ? 'at the top' : `after line ${p.newStart}`;
		return `${n} ${n === 1 ? 'line' : 'lines'} removed ${where}`;
	}
	const last = p.newStart + p.newLines - 1;
	return last === p.newStart ? `Line ${last}` : `Lines ${p.newStart} to ${last}`;
}

/** Why Commit can't be pressed, in the order things have to be put right. */
export function commitBlock(
	view: ChangesView,
	message: string,
	may: { commit: boolean },
	author: { name: string } | null = null
): string | null {
	if (!may.commit) return 'You can only look at this project’s changes.';
	if (view.blocked) return blockedWords(view.blocked);
	if (view.detached || !view.branch) {
		return 'You’re not on a branch, so a commit here could get lost. Switch to one in a terminal.';
	}
	// A member's commit carries a name of its own.
	if (!author && !view.identity) return 'Git doesn’t know your name and email yet.';
	if (tickedFiles(view).length === 0) return 'Tick what goes in the next commit.';
	if (!message.trim()) return 'Write a message.';
	if (author && !author.name.trim()) return 'Say what name the commit carries.';
	return null;
}

export function blockedWords(why: NonNullable<ChangesView['blocked']>): string {
	return why === 'conflict'
		? 'Some files have conflicts. Resolve them in a terminal first.'
		: `A ${why} is under way. Finish or stop it in a terminal first.`;
}

/** What a commit that didn't happen says. */
export function failureWords(p: CommitProgress): { title: string; body: string } {
	const kept = 'Your ticks and message are kept.';
	const lock = p.lock ? ` If no other git is running, delete the file ${p.lock}.` : '';
	if (p.state === 'stopped') {
		const during = lock && ` It was stopped while git was writing.${lock}`;
		return { title: 'Stopped. Nothing was committed', body: `${kept}${during}` };
	}
	if (p.state === 'timedOut') {
		return {
			title: 'Nothing was committed',
			body: `The project’s own check took more than 30 minutes, so it was stopped. ${kept}${lock}`,
		};
	}
	if (p.reason === 'unsure') {
		return {
			title: 'Couldn’t tell whether it was committed',
			body: 'Look at the list and the last commit before you try again. Your message is kept.',
		};
	}
	const why = {
		check: 'The project’s own check failed.',
		signing: 'Git couldn’t sign the commit.',
		moved: 'Someone else committed at the same moment. Look at what’s left, then commit again.',
		locked: `Another git command is using this project, or one was cut short.${lock}`,
		git: 'Git couldn’t make the commit.',
	}[p.reason ?? 'git'];
	return { title: 'Nothing was committed', body: `${why} ${kept}` };
}

/** Files that were in the list and that someone else's commits took. */
export function takenBy(
	before: readonly ChangedFile[],
	after: readonly ChangedFile[],
	committed: readonly string[]
): string[] {
	const now = new Map(after.map((f) => [f.path, f.seen]));
	const theirs = new Set(committed);
	return before.filter((f) => theirs.has(f.path) && now.get(f.path) !== f.seen).map((f) => f.path);
}

/** A long name is cut in the middle, so its ending stays. */
export function shortName(name: string, max: number): string {
	if (name.length <= max) return name;
	const end = Math.min(12, Math.floor(max / 2));
	return `${name.slice(0, max - end - 1)}…${name.slice(-end)}`;
}

export function splitPath(path: string): [dir: string, name: string] {
	const at = path.replace(/\/$/, '').lastIndexOf('/');
	return [path.slice(0, at + 1), path.slice(at + 1)];
}

/** "512 B", "3 KB", "4.2 MB", "1.3 GB". */
export function sizeWords(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	let n = bytes / 1024;
	for (const unit of ['KB', 'MB']) {
		if (n < 1024) return `${n < 10 && unit !== 'KB' ? n.toFixed(1) : Math.round(n)} ${unit}`;
		n /= 1024;
	}
	return `${n < 10 ? n.toFixed(1) : Math.round(n)} GB`;
}
