// What a file's editor has to say about versions other than the one in it: one
// that was saved meanwhile, one that was kept beside the file, and a second
// draft from another window or an earlier run.

import { useCallback, useEffect, useState } from 'react';
import { forgetOtherDraft, type OtherDraft, otherDrafts } from '@/lib/editing/kept-drafts';
import { usePaneStore } from '@/lib/panes/pane-store';
import { splitPath } from '@/lib/paths/spelling';
import { personOnly } from '@/lib/person-only';
import { changesLastBy, fsIgnored, fsKind, fsStat, fsTrash, fsWriteText } from '@/lib/tauri-cmd';
import { errorText, onDay } from '@/lib/work-lists/words';
import { Notice, SmallButton } from '@/shell/changes/bits';
import { useWho } from '@/shell/changes/use-changes';
import { useFileProject } from '@/viewer/history/file-project';
import { ConflictBanner, DiffPanel, WRAPS } from './conflict-banner';
import { copyPath, type Exposed, exposedBy, freeCopyPath, tagOf } from './copy-name';
import { encodeForSave, NO_FILE } from './text-document';
import type { TextDocument } from './use-text-document';

const ignored = async (dir: string, names: string[]) => fsIgnored(dir, names);
const nameIn = (path: string) => splitPath(path).name;

export function FileNotices({
	path,
	doc,
	asking,
	pages,
}: {
	path: string;
	doc: TextDocument;
	/** There is something of the person's to choose about. */
	asking: boolean;
	/** Shows both versions as pages, below this. For a file that is one. */
	pages?: { shown: boolean; toggle: () => void };
}) {
	return (
		// In a small pane the text stays in view.
		<div className="max-h-[60%] shrink-0 overflow-y-auto empty:hidden">
			{asking && doc.conflict && (
				<FileConflict path={path} doc={doc} conflict={doc.conflict} pages={pages} />
			)}
			{doc.other && (
				<OtherVersionNotice
					key={doc.other.path}
					path={doc.other.path}
					from={path}
					title={`${doc.other.whose === 'mine' ? 'Your version' : 'The other version'} is in ${nameIn(doc.other.path)}`}
					onClose={() => doc.tellOther(null)}
				/>
			)}
			{doc.load.kind === 'ready' && <OtherDraftNotice path={path} paneId={doc.paneId} doc={doc} />}
		</div>
	);
}

/** A free name beside `path` for each of `tags`, looked up again with `again`. */
type Copy = { path: string; exposed: Exposed };

export function useCopyPaths(path: string, tag: string | null, again: unknown): Copy | null {
	const [found, setFound] = useState<Copy | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `again` asks for another look
	useEffect(() => {
		setFound(null);
		if (tag === null) return;
		let gone = false;
		freeCopyPath(path, tag, async (p) => (await fsKind(p)) !== 'missing', ignored)
			// The save itself never writes over a file, so a guess is safe.
			.catch(() => ({ path: copyPath(path, tag), exposed: 'unknown' as const }))
			.then((p) => !gone && setFound(p));
		return () => {
			gone = true;
		};
	}, [path, tag, again]);
	return found;
}

/** Who saved what is on disk now, when a hook reported it, and when. */
export function useSavedBy(path: string, text: string | null) {
	const project = useFileProject(path);
	const root = project?.root;
	const file = project?.file;
	const who = useWho();
	const [saved, setSaved] = useState<{
		by: Awaited<ReturnType<typeof changesLastBy>>;
		at: number | null;
	} | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: another text is another save
	useEffect(() => {
		setSaved(null);
		if (text === null) return;
		let gone = false;
		const look = async () => {
			const by = root && file ? await changesLastBy(root, file).catch(() => null) : null;
			const at = by?.at ?? (await fsStat(path).then((s) => s.modifiedMs));
			if (!gone) setSaved({ by, at: at || null });
		};
		look().catch(() => !gone && setSaved({ by: null, at: null }));
		return () => {
			gone = true;
		};
	}, [path, root, file, text]);
	return saved && { name: saved.by ? who.nameOf([saved.by.who]) : null, at: saved.at };
}

function FileConflict({
	path,
	doc,
	conflict,
	pages,
}: {
	path: string;
	doc: TextDocument;
	conflict: NonNullable<TextDocument['conflict']>;
	pages?: { shown: boolean; toggle: () => void };
}) {
	const text = conflict.kind === 'changed' ? conflict.theirs : null;
	const saved = useSavedBy(path, text);
	const [tries, setTries] = useState(0);
	const again = `${tries} ${text}`;
	const mine = useCopyPaths(path, 'mine', again);
	const theirs = useCopyPaths(path, saved ? tagOf(saved.name) : null, again);
	const both = (use: 'mine' | 'theirs') => {
		const copy = use === 'mine' ? theirs : mine;
		if (!copy) return;
		// Taken a moment ago: nothing was written, and the next name is shown.
		void doc.keepBoth(use, copy.path).then((r) => r !== 'done' && setTries((n) => n + 1));
	};
	return (
		<ConflictBanner
			conflict={conflict}
			mine={doc.draft}
			busy={doc.busy !== null}
			dirty={doc.dirty}
			who={saved?.name}
			at={saved?.at}
			names={mine && theirs ? { mine: nameIn(mine.path), theirs: nameIn(theirs.path) } : null}
			warning={mine && theirs && <ExposedWarning path={path} copies={[mine, theirs]} />}
			pages={pages}
			onKeepBoth={both}
			onKeepMine={() => void doc.keepMine()}
			onLoadTheirs={() => void doc.loadTheirs()}
			onDiscard={() => void doc.cancel()}
		/>
	);
}

/** The file is kept out of Git, and a copy of it wouldn't be. */
export function ExposedWarning({ path, copies }: { path: string; copies: Copy[] }) {
	const name = nameIn(path);
	const open = copies.filter((c) => c.exposed === 'yes').map((c) => nameIn(c.path));
	if (open.length === 0) {
		if (!copies.some((c) => c.exposed === 'unknown')) return null;
		return (
			<span className="block">
				Couldn’t check whether Git ignores {name}. If it does, a copy could still be committed.
			</span>
		);
	}
	return (
		<strong className="block font-medium text-foreground">
			Git ignores {name}, but not {open.join(' or ')}. Whatever is secret in it could be committed.
		</strong>
	);
}

/** Where the version that wasn't used is: a build or a test may pick it up. */
export function OtherVersionNotice({
	path,
	from,
	title,
	onClose,
}: {
	path: string;
	/** The file it is a version of. */
	from: string;
	title: string;
	onClose: () => void;
}) {
	const [state, setState] = useState<'there' | 'deleting' | { failed: string }>('there');
	const [exposed, setExposed] = useState<Exposed>('no');
	useEffect(() => {
		let gone = false;
		void exposedBy(from, path, ignored).then((e) => !gone && setExposed(e));
		return () => {
			gone = true;
		};
	}, [from, path]);
	const remove = () => {
		setState('deleting');
		fsTrash(path).then(onClose, (e) => setState({ failed: errorText(e) }));
	};
	return (
		<div data-state="editor-other-version" className="shrink-0 border-b border-border p-3">
			<Notice
				kind={exposed === 'yes' ? 'warn' : 'plain'}
				title={title}
				actions={
					<>
						<SmallButton onClick={() => usePaneStore.getState().revealPath(path)}>
							Show in Files
						</SmallButton>
						<SmallButton {...personOnly} disabled={state === 'deleting'} onClick={remove}>
							Move it to the trash
						</SmallButton>
						<SmallButton quiet onClick={onClose}>
							Close
						</SmallButton>
					</>
				}
			>
				It’s an ordinary file beside this one. Delete it when you no longer need it.
				<ExposedWarning path={from} copies={[{ path, exposed }]} />
				{typeof state === 'object' && (
					<span role="alert" className="block text-[var(--danger-text)]">
						Couldn’t delete it: {state.failed}
					</span>
				)}
			</Notice>
		</div>
	);
}

/** Of two drafts the newest is in the editor. This offers the other. */
function OtherDraftNotice({
	path,
	paneId,
	doc,
}: {
	path: string;
	paneId: string | null;
	doc: TextDocument;
}) {
	const [others, setOthers] = useState<OtherDraft[]>([]);
	const look = useCallback(() => setOthers(otherDrafts(path, paneId)), [path, paneId]);
	useEffect(look, [look]);
	const [tries, setTries] = useState(0);
	const [show, setShow] = useState(false);
	const [failed, setFailed] = useState<string | null>(null);
	const other = others[0];
	const copy = useCopyPaths(path, other ? 'mine' : null, `${tries} ${other?.name}`);
	// The file, or the draft in the editor, says the same.
	if (!other || other.draft.draft === doc.draft) return null;
	const { draft, meta } = other.draft;
	const letGo = () => {
		forgetOtherDraft(other);
		look();
	};
	const keep = async () => {
		if (!copy) return;
		setFailed(null);
		try {
			const done = await fsWriteText(copy.path, encodeForSave(draft, meta), NO_FILE);
			if (done && done.outcome !== 'saved') return setTries((n) => n + 1);
			doc.tellOther({ path: copy.path, whose: 'mine' });
			letGo();
		} catch (e) {
			setFailed(errorText(e));
		}
	};
	return (
		<div data-state="editor-other-draft" className="shrink-0 border-b border-border p-3">
			<Notice
				kind="plain"
				title="There’s another unsaved version of this file"
				actions={
					<>
						<SmallButton className={WRAPS} disabled={!copy} onClick={() => void keep()}>
							Save it{copy && ` as ${nameIn(copy.path)}`}
						</SmallButton>
						<SmallButton quiet aria-expanded={show} onClick={() => setShow((v) => !v)}>
							{show ? 'Hide what differs' : 'Show what differs'}
						</SmallButton>
						<SmallButton quiet {...personOnly} onClick={letGo}>
							Discard it
						</SmallButton>
					</>
				}
			>
				You typed it in another window or before a restart
				{other.at ? `, ${onDay(other.at, Date.now())}` : ''}. The newest is in the editor.
				{copy && <ExposedWarning path={path} copies={[copy]} />}
				{failed && (
					<span role="alert" className="block text-[var(--danger-text)]">
						Couldn’t save it: {failed}
					</span>
				)}
			</Notice>
			{show && (
				<DiffPanel
					theirs={doc.draft}
					mine={draft}
					theirsLabel="in the editor"
					mineLabel="the other unsaved version"
				/>
			)}
		</div>
	);
}
