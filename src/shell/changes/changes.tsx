// The Changes tab: what changed since the last commit, who changed it where
// that is known, what goes in the next commit, and the way back.
//
// A tick is Git's own staging, so this shows what was staged anywhere else and
// ticks nothing by itself. What the host refuses, it explains; what is
// reverted can be put back.

import { Lock } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { cn } from '@/components/ui/utils';
import { usePaneStore } from '@/lib/panes/pane-store';
import { formatClock } from '@/lib/relative-time';
import { gitTrouble } from '@/lib/shell/git-refusals';
import { useShellStore } from '@/lib/shell/shell-store';
import {
	type ChangesReply,
	type ChangesView,
	type CommitAuthor,
	type CommitProgress,
	changesCommit,
	changesCommitStop,
	changesLeaveInterrupted,
	changesRestore,
	type SavedCopy,
	changesRevert,
	changesStage,
	changesStartTracking,
	changesUndoCommit,
} from '@/lib/tauri-cmd';
import { toast } from '@/lib/toast';
import { putCopyBack } from '@/shell/artifact-studio/versions-swap';
import { personOnly } from '@/lib/person-only';
import { openSessionInPane } from '@/shell/companion/seat-actions';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { askToFix, interrupt, whoToAsk } from './agents';
import { Empty, Notice, Output, SmallButton } from './bits';
import './changes.css';
import { CopiesDetail } from './copies';
import { CommitDetail, FileDetail } from './detail';
import { ChangeList } from './list';
import {
	blockedWords,
	canTick,
	commitBlock,
	failureWords,
	filesWord,
	type Group,
	groupsOf,
	itemsOf,
	LOOK_ONLY,
	NO_COMMIT,
	QUIET,
	QUIET_S,
	partName,
	requestOf,
	type Row,
	splitPath,
	summary,
	tickedFiles,
} from './model';
import { type RevertAsk, RevertDialog } from './revert-dialog';
import {
	errorText,
	isOneFileShare,
	setDraft,
	useChanges,
	useChangesRoot,
	useDraft,
	useAuthor,
	useMay,
	useRun,
	useWho,
} from './use-changes';
import { useCommitProgress, useTaken } from './use-commit';

type Side = { kind: 'file'; key: string } | { kind: 'commit'; oid: string } | { kind: 'copies' };

export function Changes() {
	const root = useChangesRoot();
	const project = useShellStore(
		(s) => s.projects.find((p) => p.id === s.activeProjectId)?.display_name
	);
	if (isOneFileShare()) {
		return (
			<Page info="Not shared with you">
				<Empty title="This project’s changes aren’t shared with you">
					You were given one file. Only an owner can share the whole project.
				</Empty>
			</Page>
		);
	}
	// Another project is another page: nothing carries over.
	return root ? (
		<ChangesPage key={root} root={root} />
	) : (
		<Page info={null}>
			<Empty title="This project has no folder">
				{project ? `${project} has` : 'It has'} no files, so there are no changes to show.
			</Empty>
		</Page>
	);
}

function Page({ info, end, children }: { info: ReactNode; end?: ReactNode; children: ReactNode }) {
	return (
		<section
			aria-label="Changes"
			className="@container/changes flex h-full min-h-0 flex-col bg-background text-[13px] text-foreground"
		>
			<div className="flex min-h-9 shrink-0 items-center gap-3 overflow-hidden whitespace-nowrap border-b border-border-soft py-1 pl-3.5 pr-2 text-muted-foreground">
				{info}
				{end && <span className="ml-auto flex shrink-0 items-center gap-2">{end}</span>}
			</div>
			{children}
		</section>
	);
}

function ChangesPage({ root }: { root: string }) {
	const query = useChanges(root);
	const view = query.data;
	const access = useMay();
	const lookOnly = view?.lookOnly !== undefined;
	const may = lookOnly ? { ...access, write: false, commit: false, why: LOOK_ONLY } : access;
	const { author, set: setAuthor } = useAuthor(may.member);
	const who = useWho();
	const { run, busy, refused, setRefused } = useRun(root);
	const { taken, clear: clearTaken, ours } = useTaken(root, view);
	const message = useDraft((s) => s.byRoot[root] ?? '');
	const [side, setSide] = useState<Side | null>(null);
	/** Narrow panes show the list or the detail, not both. */
	const [inDetail, setInDetail] = useState(false);
	const [ask, setAsk] = useState<RevertAsk | null>(null);

	const undoCommit = useCallback(
		async (oid: string) => {
			const r = await run((at) => changesUndoCommit(at, oid));
			if (!r) return;
			if (r.view) ours(r.view.head);
			// The words come back too, unless new ones were written since.
			if (r.message && !useDraft.getState().byRoot[root]) setDraft(root, r.message);
			toast({ label: 'Commit undone. Its files are ticked again.' });
		},
		[run, ours, root]
	);
	const onEnd = useCallback(
		(p: CommitProgress) => {
			if (p.state !== 'committed' || !p.oid) return;
			const oid = p.oid;
			ours(oid);
			setDraft(root, '');
			const n = p.changedByHook.length;
			toast({
				label: `Committed ${filesWord(p.files)} as ${oid.slice(0, 7)}${
					n ? `. The project’s checks changed ${filesWord(n)}` : ''
				}`,
				action: { label: 'Undo', run: () => undoCommit(oid) },
			});
		},
		[ours, root, undoCommit]
	);
	const { progress, clear: clearProgress } = useCommitProgress(root, view, onEnd);

	const files = view?.files;
	const groups = useMemo(() => groupsOf(files ?? [], who.nameOf), [files, who]);
	const rows = useMemo(() => groups.flatMap((g) => g.rows), [groups]);
	// The row shown: the chosen one while it lasts, else the first.
	const chosen = side?.kind === 'file' ? rows.find((r) => r.key === side.key) : undefined;
	const shown = side === null || side.kind === 'file' ? (chosen ?? rows[0]) : undefined;
	useEffect(() => {
		if (side?.kind === 'file' && !chosen) setInDetail(false);
	}, [side, chosen]);

	const openSide = (to: Side) => {
		setSide(to);
		setInDetail(true);
	};
	const back = () => {
		setInDetail(false);
		// Once the list is on screen again.
		requestAnimationFrame(() =>
			document.querySelector<HTMLElement>('[data-row-main][tabindex="0"]')?.focus()
		);
	};
	const closeSide = () => {
		setSide(null);
		setInDetail(false);
	};

	// Its result can be here before the list that no longer has it under way:
	// nothing is running then, and nothing may start until that list is in.
	const waiting = view?.committing != null;
	const over =
		progress !== null && progress.state !== 'running' && progress.id === view?.committing;
	const committing = waiting && !over;
	const stuck = busy || waiting || view?.blocked != null;
	const tick = (of: readonly Row[], on: boolean) =>
		void run((at) => changesStage(at, itemsOf(of), on)).then((r) => savedNote(r));
	const savedNote = (r: ChangesReply | null) => {
		if (r?.copy) toast({ label: 'The version that was ticked before is in Saved copies.' });
	};
	const restore = async (copy: string) => {
		const r = await run((at) => changesRestore(at, copy));
		if (r) toast({ label: 'Put back.' });
	};
	/** A page from the studio: its name is taken by now, so beside it. */
	const putPageBack = async (copy: SavedCopy) => {
		try {
			toast({ label: `Put back as ${await putCopyBack(root, copy)}.` });
			void query.refetch();
		} catch (e) {
			toast({ label: `Couldn’t put it back: ${errorText(e)}`, variant: 'error' });
		}
	};
	const revert = async (a: RevertAsk) => {
		setAsk(null);
		if (a.working) await Promise.all(a.working.ids.map(interrupt));
		const r = await run((at) => changesRevert(at, itemsOf(a.rows)));
		const copy = r?.copy;
		if (!copy) return;
		toast({
			label: `Reverted ${nameOfRows(a.rows)}. A copy is in Saved copies.`,
			action: { label: 'Undo', run: () => restore(copy) },
		});
	};
	const askRevert = (of: Row[], all: RevertAsk['all']) => {
		const working = [
			...new Map(
				of
					.flatMap((r) => (r.parts ?? r.file.parts).flatMap((p) => p.who))
					.filter((w) => who.working([w]))
					.map((w) => [w.id, w])
			).values(),
		];
		const a: RevertAsk = {
			rows: of,
			all,
			working: working.length ? { name: who.nameOf(working), ids: working.map((w) => w.id) } : null,
		};
		if (a.all || a.working) setAsk(a);
		else void revert(a);
	};
	const commit = () => {
		if (!view || commitBlock(view, message, may, author) || stuck) return;
		clearProgress();
		clearTaken();
		void run((at) => changesCommit(at, requestOf(view, message), author ?? undefined)).then(
			(r) => r?.committed && onEnd(r.committed)
		);
	};

	const trouble = query.isError ? gitTrouble(errorText(query.error)) : null;
	if (!view && trouble?.kind === 'never') {
		return (
			<Page info="Not shown here">
				<Empty title="What changed isn’t shown here">
					{trouble.why} Use git in a terminal for this project.
				</Empty>
			</Page>
		);
	}
	if (!view) {
		return (
			<Page info={query.isError ? 'Couldn’t read git changes' : 'Reading…'}>
				{query.isError ? (
					<div className="p-3.5">
						<Notice
							kind="danger"
							title="Couldn’t read git changes"
							actions={
								<PanelButton kind="outline" onClick={() => void query.refetch()}>
									Try again
								</PanelButton>
							}
						>
							{errorText(query.error)}
						</Notice>
					</div>
				) : (
					<div role="status" className="flex flex-col gap-3 p-4">
						<span className="sr-only">Reading what changed…</span>
						{[40, 28, 34].map((w) => (
							<span
								key={w}
								aria-hidden
								className="h-3 animate-pulse rounded bg-[var(--bg-raised)] motion-reduce:animate-none"
								style={{ width: `${w}%` }}
							/>
						))}
					</div>
				)}
			</Page>
		);
	}
	if (view.state === 'unsupported') {
		return (
			<Page info="Can’t be read here">
				<Empty title="Changes doesn’t work in this folder yet">
					It’s in a network folder or in WSL, where Ikenga can’t read git from Windows so far. Use
					git in a terminal for now.
				</Empty>
			</Page>
		);
	}
	if (view.state === 'noGit') {
		return (
			<Page info="Git isn’t installed">
				<Empty
					title="Git isn’t installed on this computer"
					action={
						<PanelButton kind="outline" onClick={() => void query.refetch()}>
							Look again
						</PanelButton>
					}
				>
					This folder is tracked by git, and Ikenga needs git to read what changed. If you install
					it now, restart Ikenga afterwards.
				</Empty>
			</Page>
		);
	}
	if (view.state !== 'ready') {
		return (
			<Page info={view.state === 'inside' ? 'Part of a larger git project' : 'No git here'}>
				{refused && (
					<div className="p-3.5">
						<Notice kind="danger" title={refused.message} />
					</div>
				)}
				{view.state === 'inside' ? (
					<Empty title="This folder is part of a larger git project">
						Open that project’s top folder in Ikenga to see and commit its changes.
					</Empty>
				) : (
					<Empty
						title="This folder isn’t tracked by git"
						action={
							may.write && (
								<PanelButton
									kind="outline"
									disabled={busy}
									onClick={() => void run(changesStartTracking)}
								>
									Start tracking it
								</PanelButton>
							)
						}
					>
						Ikenga can’t show or undo changes.
						{lookOnly && ' To track it, run “git init” here in a terminal.'}
					</Empty>
				)}
			</Page>
		);
	}

	const all = rows.filter((r) => canTick(r.file));
	const allIn = all.length > 0 && all.every((r) => r.tick === 'in');
	const failure =
		progress && progress.state !== 'running' && progress.state !== 'committed' ? progress : null;
	const notices = (
		<Notices
			view={view}
			nameless={author !== null || lookOnly || view.noCommit !== undefined}
			stale={query.isError ? { why: errorText(query.error), at: query.dataUpdatedAt } : null}
			retry={() => void query.refetch()}
		>
			{failure && (
				<Failure
					p={failure}
					onAgain={commitBlock(view, message, may, author) || stuck ? null : commit}
					ask={whoToAsk(view, who, failure.output)}
					onClose={clearProgress}
				/>
			)}
			{view.interrupted && may.write && (
				<Interrupted
					it={view.interrupted}
					disabled={busy}
					onBack={() => view.interrupted && void restore(view.interrupted.id)}
					onLeave={() =>
						void run((at) => changesLeaveInterrupted(at, view.interrupted?.id ?? '')).then(
							(r) => r && toast({ label: 'Left as it is. The copy is in Saved copies.' })
						)
					}
				/>
			)}
			{refused && (
				<Notice
					kind={refused.code === 'error' || refused.code === 'copyFailed' ? 'danger' : 'warn'}
					title={refused.message}
					actions={<SmallButton onClick={() => setRefused(null)}>OK</SmallButton>}
				/>
			)}
			{taken && (
				<Notice
					kind="warn"
					title={`${filesWord(taken.files)} from this list ${taken.files === 1 ? 'was' : 'were'} just committed`}
					actions={
						<>
							<SmallButton onClick={() => openSide({ kind: 'commit', oid: taken.oid })}>
								See that commit
							</SmallButton>
							<SmallButton quiet onClick={clearTaken}>
								OK
							</SmallButton>
						</>
					}
				>
					At {formatClock(new Date(taken.at))}, as{' '}
					<span className="font-mono">{taken.oid.slice(0, 7)}</span>
					{taken.commits > 1 && ` and ${taken.commits - 1} more`}. Not from this tab.
					{may.write && !view.noCommit && ' Check your message still fits.'}
				</Notice>
			)}
		</Notices>
	);

	return (
		<Page
			info={
				<>
					<span
						title={view.branch ?? undefined}
						className="min-w-0 truncate font-mono text-foreground"
					>
						{view.branch ?? 'Not on a branch'}
					</span>
					<span className="shrink-0">{summary(view)}</span>
				</>
			}
			end={
				<>
					{!may.write && (
						<span className="flex items-center gap-1.5 text-xs">
							<Lock aria-hidden className="h-3.5 w-3.5" />
							View only
						</span>
					)}
					{may.write && all.length > 0 && (
						<SmallButton quiet disabled={stuck} onClick={() => tick(all, !allIn)}>
							{allIn ? 'Untick everything' : 'Tick everything'}
						</SmallButton>
					)}
					<SmallButton onClick={() => openSide({ kind: 'copies' })}>Saved copies</SmallButton>
				</>
			}
		>
			<div className="flex min-h-0 flex-1">
				<div
					className={cn(
						'flex w-full shrink-0 flex-col border-border bg-[var(--bg-surface)] @min-[44rem]/changes:flex @min-[44rem]/changes:w-[min(400px,45%)] @min-[44rem]/changes:border-r',
						inDetail && 'hidden'
					)}
				>
					<div className="min-h-0 flex-1 overflow-y-auto p-2">
						{notices}
						{rows.length === 0 ? (
							<Empty title="Nothing to commit">Changes you or an agent make appear here.</Empty>
						) : (
							<>
								{may.write && (
									<p className="px-2 pb-2 pt-1.5 text-xs text-muted-foreground">
										Ticked changes go in the next commit. Git calls this staging.
									</p>
								)}
								<ChangeList
									groups={groups}
									who={who}
									selected={shown?.key ?? null}
									onSelect={(r) => openSide({ kind: 'file', key: r.key })}
									disabled={stuck}
									acts={
										may.write
											? {
													tick,
													revert: (g: Group) =>
														askRevert(
															g.rows.filter((r) => !r.file.lock),
															{ name: who.nameOf(g.who), known: g.key !== '' }
														),
													openSession: openSessionInPane,
												}
											: null
									}
								/>
							</>
						)}
					</div>
					{may.write && view.noCommit ? (
						<p className="shrink-0 border-t border-border px-3 py-2.5 text-muted-foreground">
							{NO_COMMIT}
						</p>
					) : may.write ? (
						<CommitBox
							view={view}
							committing={committing}
							message={message}
							onMessage={(m) => setDraft(root, m)}
							author={author}
							onAuthor={setAuthor}
							block={commitBlock(view, message, may, author)}
							progress={committing ? progress : null}
							busy={busy || waiting}
							onCommit={commit}
							onStop={() => view.committing && void changesCommitStop(root, view.committing)}
						/>
					) : (
						<div className="flex shrink-0 items-center gap-2 border-t border-border px-3 py-2">
							<span className="flex-1 text-muted-foreground">{may.why}</span>
							{!lookOnly && <SmallButton aria-disabled="true">Commit</SmallButton>}
						</div>
					)}
				</div>
				<div
					className={cn(
						'min-w-0 flex-1 flex-col bg-[var(--bg-sunken)] @min-[44rem]/changes:flex',
						inDetail ? 'flex' : 'hidden'
					)}
				>
					{side?.kind === 'commit' ? (
						<CommitDetail root={root} oid={side.oid} onBack={back} onClose={closeSide} />
					) : side?.kind === 'copies' ? (
						<CopiesDetail
							root={root}
							who={who}
							disabled={stuck}
							onRestore={
								access.write
									? (c) => void (c.why === 'swapped' ? putPageBack(c) : restore(c.id))
									: null
							}
							keep={may.keep}
							onBack={back}
							onClose={closeSide}
						/>
					) : (
						shown && (
							<FileDetail
								key={shown.file.path}
								root={root}
								row={shown}
								who={who}
								disabled={stuck}
								onOpen={(p) =>
									usePaneStore.getState().addTab(usePaneStore.getState().focusedId, {
										kind: 'artifact',
										path: `${root}/${p}`,
									})
								}
								onBack={back}
								acts={
									may.write
										? {
												tick: (r, on) => tick([r], on),
												revert: (r) => askRevert([r], null),
											}
										: null
								}
							/>
						)
					)}
				</div>
			</div>
			<RevertDialog ask={ask} onCancel={() => setAsk(null)} onRevert={(a) => void revert(a)} />
		</Page>
	);
}

/** "round.ts", "lines 3 to 4 of round.ts", "2 files". */
function nameOfRows(rows: readonly Row[]): string {
	const [row] = rows;
	if (!row || rows.length > 1) return filesWord(rows.length);
	const name = splitPath(row.file.path)[1];
	const [part] = row.parts ?? [];
	if (!part || row.parts?.length !== 1 || !row.file.byPart) return name;
	const p = partName(part);
	return `${p.charAt(0).toLowerCase()}${p.slice(1)} of ${name}`;
}

function Notices({
	view,
	nameless,
	stale,
	retry,
	children,
}: {
	view: ChangesView;
	/** Git's own name isn't needed: commits here carry another, or none is made. */
	nameless: boolean;
	stale: { why: string; at: number } | null;
	retry: () => void;
	children: ReactNode;
}) {
	return (
		<div className="flex flex-col gap-2 pb-2 empty:hidden">
			{stale && (
				<Notice
					kind="danger"
					title="Couldn’t read git changes"
					actions={<SmallButton onClick={retry}>Try again</SmallButton>}
				>
					Files may have changed. The last check was at {formatClock(new Date(stale.at))}.{' '}
					{stale.why}
				</Notice>
			)}
			{view.blocked && <Notice kind="warn" title={blockedWords(view.blocked)} />}
			{!nameless && !view.identity && !view.blocked && (
				<Notice kind="plain" title="Git doesn’t know your name and email yet">
					A commit carries both. Set them once in a terminal:
					<code className="mt-2 block whitespace-pre-wrap rounded-[var(--radius-md)] border border-border bg-[var(--bg-sunken)] px-2.5 py-2 font-mono text-foreground">
						{
							'git config --global user.name "Your name"\ngit config --global user.email you@example.com'
						}
					</code>
				</Notice>
			)}
			{children}
		</div>
	);
}

function Failure({
	p,
	onAgain,
	ask,
	onClose,
}: {
	p: CommitProgress;
	onAgain: (() => void) | null;
	ask: { id: string; name: string } | null;
	onClose: () => void;
}) {
	const { title, body } = failureWords(p);
	return (
		<>
			<Notice
				kind={p.state === 'stopped' ? 'plain' : 'danger'}
				title={title}
				actions={
					<>
						{p.reason === 'check' && ask && (
							<SmallButton onClick={() => void askToFix(ask, p.output)}>
								Ask {ask.name} to fix it
							</SmallButton>
						)}
						{onAgain && (
							<SmallButton quiet {...personOnly} onClick={onAgain}>
								Try again
							</SmallButton>
						)}
						<SmallButton quiet onClick={onClose}>
							OK
						</SmallButton>
					</>
				}
			>
				{body}
			</Notice>
			{p.output.trim() && <Output text={p.output.trimEnd()} />}
		</>
	);
}

/** A file was half written when Ikenga or the computer stopped. */
function Interrupted({
	it,
	disabled,
	onBack,
	onLeave,
}: {
	it: NonNullable<ChangesView['interrupted']>;
	disabled: boolean;
	onBack: () => void;
	onLeave: () => void;
}) {
	const [one] = it.files;
	return (
		<Notice
			kind="danger"
			title="A revert was interrupted"
			actions={
				<>
					<SmallButton {...personOnly} disabled={disabled} onClick={onBack}>
						Put back
					</SmallButton>
					<SmallButton quiet disabled={disabled} onClick={onLeave}>
						Leave as it is
					</SmallButton>
				</>
			}
		>
			{it.files.length === 1 && one ? (
				<>
					<span className="font-mono">{splitPath(one)[1]}</span> may be half written.
				</>
			) : (
				`One of these ${filesWord(it.files.length)} may be half written: ${it.files
					.slice(0, 5)
					.map((p) => splitPath(p)[1])
					.join(', ')}${it.files.length > 5 ? ` and ${it.files.length - 5} more` : ''}.`
			)}{' '}
			The copy from before is there. If you put it back, what is there now is kept as well.
		</Notice>
	);
}

function AuthorField({
	label,
	value,
	autoComplete,
	onChange,
}: {
	label: string;
	value: string;
	autoComplete: string;
	onChange: (value: string) => void;
}) {
	return (
		<label className="flex min-w-40 flex-1 flex-col gap-1 text-xs text-muted-foreground">
			{label}
			<input
				value={value}
				autoComplete={autoComplete}
				onChange={(e) => onChange(e.target.value)}
				className="h-7 rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-sunken)] px-2.5 text-[13px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
			/>
		</label>
	);
}

function CommitBox({
	view,
	committing,
	message,
	onMessage,
	author,
	onAuthor,
	block,
	progress,
	busy,
	onCommit,
	onStop,
}: {
	view: ChangesView;
	committing: boolean;
	message: string;
	onMessage: (m: string) => void;
	/** Who a member's commit says made it; `null` for the owner. */
	author: CommitAuthor | null;
	onAuthor: (author: CommitAuthor) => void;
	block: string | null;
	progress: CommitProgress | null;
	busy: boolean;
	onCommit: () => void;
	onStop: () => void;
}) {
	const n = tickedFiles(view).length;
	return (
		<div className="flex shrink-0 flex-col gap-1.5 border-t border-border px-3.5 py-3">
			{committing ? (
				<>
					<div role="status" className="flex items-center gap-2.5">
						<span className="flex-1">
							Running the project’s checks…{' '}
							<span className="tabular-nums text-muted-foreground">{progress?.seconds ?? 0} s</span>
						</span>
						<PanelButton kind="outline" onClick={onStop}>
							Stop
						</PanelButton>
					</div>
					{/* Always there, so that a screen reader says it when it comes. */}
					<p role="status" className="text-xs text-muted-foreground empty:hidden">
						{progress && progress.quiet >= QUIET_S && QUIET}
					</p>
					{progress?.output.trim() && <Output text={progress.output.trimEnd()} />}
				</>
			) : (
				<>
					<label htmlFor="changes-message" className="font-medium">
						Message
					</label>
					<textarea
						id="changes-message"
						value={message}
						rows={2}
						onChange={(e) => onMessage(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
								e.preventDefault();
								// Committing is a person's to do, never the bridge's.
								if (e.nativeEvent.isTrusted) onCommit();
							}
						}}
						className="min-h-[52px] resize-none rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-sunken)] px-2.5 py-1.5 text-[13px] text-foreground outline-none [field-sizing:content] max-h-40 focus-visible:ring-2 focus-visible:ring-ring"
					/>
					{author && (
						<>
							<div className="flex flex-wrap gap-x-3 gap-y-1.5">
								<AuthorField
									label="Your name on it"
									value={author.name}
									autoComplete="name"
									onChange={(name) => onAuthor({ ...author, name })}
								/>
								<AuthorField
									label="E-mail address, if you like"
									value={author.email}
									autoComplete="email"
									onChange={(email) => onAuthor({ ...author, email })}
								/>
							</div>
							<p className="text-xs text-muted-foreground">
								{author.email.trim()
									? 'The address stays in the project’s history, for everyone who has it. '
									: ''}
								This project’s own checks don’t run for your commit, and it isn’t signed.
							</p>
						</>
					)}
					<div className="flex items-center gap-2.5">
						<span id="changes-commit-note" className="flex-1 text-xs text-muted-foreground">
							{block ??
								(author
									? `To ${view.branch}, on the owner’s computer. Nothing is pushed.`
									: `To ${view.branch}, on this computer. Nothing is pushed.${view.hooks ? ' This project has hooks that run at a commit.' : ''}`)}
						</span>
						<PanelButton
							kind="primary"
							aria-disabled={block !== null || busy || undefined}
							aria-describedby="changes-commit-note"
							style={block !== null || busy ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
							{...personOnly}
							onClick={onCommit}
						>
							{n > 0 ? `Commit ${filesWord(n)}` : 'Commit'}
						</PanelButton>
					</div>
				</>
			)}
		</div>
	);
}
