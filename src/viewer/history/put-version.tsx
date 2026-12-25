// "Restore this version" and "Copy to a new file". The host saves the file as it
// is now before it writes over it, and refuses when that isn't what was shown
// here; this asks, says what was done, and offers the way back.

import { useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { useEditingStore } from '@/lib/editing/editing-store';
import { splitPath } from '@/lib/paths/spelling';
import { personOnly } from '@/lib/person-only';
import { queryKeys } from '@/lib/query-keys';
import {
	type ChangesReply,
	changesCopyVersion,
	changesRestore,
	changesRestoreVersion,
	type WhichVersion,
} from '@/lib/tauri-cmd';
import { AskDialog } from '@/shell/changes/ask-dialog';
import { Notice, SmallButton } from '@/shell/changes/bits';
import { errorText, useMay } from '@/shell/changes/use-changes';
import { ExposedWarning, OtherVersionNotice, useCopyPaths } from '@/viewer/editing/file-notices';
import { encodeForSave } from '@/viewer/editing/text-document';
import type { HistoryRow } from './versions';

/** Which version a row is. `null`: it can't be put anywhere. */
function versionOf(row: HistoryRow, file: string) {
	switch (row.kind) {
		case 'now':
			return null;
		case 'edit':
			return {
				from: file,
				which: { kind: 'text', text: encodeForSave(row.base, row.meta) } as WhichVersion,
				tag: 'before',
				name: 'what it was before you started this edit',
			};
		case 'copy':
			return {
				from: file,
				which: { kind: 'copy', id: row.copy.id } as WhichVersion,
				tag: 'saved',
				name: 'the saved copy',
			};
		case 'commit': {
			const { oid, was, path, kind, subject } = row.version;
			if (kind === 'removed') return null;
			return {
				from: path,
				which: { kind: 'commit', oid, was } as WhichVersion,
				tag: oid.slice(0, 7),
				name: `“${subject || oid.slice(0, 7)}”`,
			};
		}
	}
}

export type Told =
	| { kind: 'restored'; name: string; copy: string | null }
	| { kind: 'undone' }
	| { kind: 'copied'; path: string }
	| { kind: 'failed'; what: string; why: string };

/** After any of these: read again what they may have changed. */
function useReadAgain(root: string) {
	const qc = useQueryClient();
	return () => {
		void qc.invalidateQueries({ queryKey: queryKeys.changes.view(root) });
		void qc.invalidateQueries({ queryKey: queryKeys.changes.details(root) });
		void qc.invalidateQueries({ queryKey: ['git-status'] });
	};
}

/** Throws what a refusal says. */
const agreed = (r: ChangesReply) => {
	if (r.refused) throw new Error(r.refused.message);
	return r;
};

export function VersionActs({
	row,
	root,
	file,
	path,
	print,
	lookOnly,
	onTold,
	children,
}: {
	row: HistoryRow;
	root: string;
	/** From `root`. */
	file: string;
	path: string;
	/** Of the file as it is shown here. `null`: not read yet, or it can't be. */
	print: string | null;
	/** The host can only show versions. */
	lookOnly: boolean;
	onTold: (told: Told | null) => void;
	children?: ReactNode;
}) {
	const may = useMay();
	const canPut = may.write && !lookOnly;
	const readAgain = useReadAgain(root);
	const [busy, setBusy] = useState(false);
	const [asked, setAsked] = useState(false);
	const [tries, setTries] = useState(0);
	const unsaved = useEditingStore((s) =>
		Object.values(s.sessions).some((e) => e.path === path && !e.discarded && (e.dirty || e.stash))
	);
	const v = versionOf(row, file);
	const copy = useCopyPaths(path, v && canPut ? v.tag : null, `${tries} ${print}`);

	const run = async (what: string, act: () => Promise<Told>) => {
		if (busy) return;
		setBusy(true);
		setAsked(false);
		onTold(null);
		try {
			onTold(await act());
		} catch (e) {
			onTold({ kind: 'failed', what, why: errorText(e) });
		} finally {
			setBusy(false);
			setTries((n) => n + 1);
			readAgain();
		}
	};
	const restore = () =>
		v &&
		print !== null &&
		void run('Couldn’t restore this version', async () => {
			const r = agreed(await changesRestoreVersion(root, file, v.from, v.which, print));
			return { kind: 'restored', name: v.name, copy: r.copy ?? null };
		});
	const copyOut = () =>
		v &&
		copy &&
		void run('Couldn’t copy this version', async () => {
			await changesCopyVersion(root, file, v.from, v.which, splitPath(copy.path).name);
			return { kind: 'copied', path: copy.path };
		});

	if (!v && !children) return null;
	return (
		<div className="shrink-0 border-t border-border bg-[var(--bg-surface)] px-3 py-2">
			{v && copy && <ExposedWarning path={path} copies={[copy]} />}
			<div className="flex flex-wrap items-center gap-1">
				{v && lookOnly && (
					<p className="text-xs text-muted-foreground">
						A version can’t be restored from here on Windows yet.
					</p>
				)}
				{v && canPut && (
					<>
						<SmallButton
							{...personOnly}
							disabled={busy || print === null}
							onClick={() => (unsaved ? setAsked(true) : restore())}
						>
							Restore this version
						</SmallButton>
						<SmallButton
							quiet
							disabled={busy || !copy}
							title={copy ? splitPath(copy.path).name : undefined}
							onClick={copyOut}
						>
							Copy to a new file
						</SmallButton>
					</>
				)}
				<span className="ml-auto">{children}</span>
			</div>
			<AskDialog
				title={asked ? 'You have changes in this file that aren’t saved' : null}
				act="Restore this version"
				onAct={restore}
				onCancel={() => setAsked(false)}
			>
				<p>They aren’t touched. They stay in the editor, still not saved.</p>
				<p className="text-muted-foreground">
					This changes the file on disk. When you go back to editing, you choose which of the two to
					keep.
				</p>
			</AskDialog>
		</div>
	);
}

export function ToldNotice({
	told,
	root,
	path,
	onTold,
}: {
	told: Told;
	root: string;
	path: string;
	onTold: (told: Told | null) => void;
}) {
	const readAgain = useReadAgain(root);
	const [busy, setBusy] = useState(false);
	const close = () => onTold(null);
	if (told.kind === 'copied') {
		return (
			<OtherVersionNotice
				path={told.path}
				from={path}
				title={`This version is in ${splitPath(told.path).name}`}
				onClose={close}
			/>
		);
	}
	const undo = async (copy: string) => {
		setBusy(true);
		try {
			agreed(await changesRestore(root, copy));
			onTold({ kind: 'undone' });
		} catch (e) {
			onTold({ kind: 'failed', what: 'Couldn’t undo it', why: errorText(e) });
		} finally {
			readAgain();
		}
	};
	const name = splitPath(path).name;
	const copy = told.kind === 'restored' ? told.copy : null;
	return (
		<div data-state="history-told" className="shrink-0 border-b border-border p-3">
			<Notice
				kind={told.kind === 'failed' ? 'danger' : 'plain'}
				title={
					told.kind === 'failed'
						? told.what
						: told.kind === 'undone'
							? `${name} is as it was before`
							: `${name} is restored`
				}
				actions={
					<>
						{copy && (
							<SmallButton {...personOnly} disabled={busy} onClick={() => void undo(copy)}>
								Undo
							</SmallButton>
						)}
						<SmallButton quiet onClick={close}>
							Close
						</SmallButton>
					</>
				}
			>
				{told.kind === 'failed'
					? told.why
					: told.kind === 'restored' &&
						(copy
							? `It’s back to ${told.name}. What it said until now is a saved copy in this list.`
							: `It’s back to ${told.name}. There was no file, so there was nothing to save first.`)}
			</Notice>
		</div>
	);
}
