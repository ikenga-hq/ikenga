// The studio on one page: the page, what is said about it, and its versions.
//
// The page's text is a `useTextDocument`: watched, saved only over what was
// read, and kept while unsaved. Every edit made here goes through it.

import type { ArtifactManifest } from '@ikenga/contract/artifact';
import { type FocusEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels';
import { Tab, TabStrip } from '@/components/ui/tab-strip';
import { extractManifestJson } from '@/lib/artifact/manifest-from-file';
import { writeManifestIntoHtml } from '@/lib/artifact/manifest-write';
import { copyText } from '@/lib/clipboard';
import { sessionKey, useEditingStore } from '@/lib/editing/editing-store';
import { useNotKept } from '@/lib/editing/kept-drafts';
import { focusMarkerProps } from '@/lib/keymap/context-keys';
import { useCommands } from '@/lib/keymap/dispatcher';
import { usePaneStore } from '@/lib/panes/pane-store';
import { pathKey } from '@/lib/paths/spelling';
import { useRecordRecentArtifact } from '@/lib/shell/artifact-grid-recent-artifacts';
import { BothPages } from '@/shell/artifact-studio/both-pages';
import { CommentCard } from '@/shell/artifact-studio/comment-card';
import { CommentPins } from '@/shell/artifact-studio/comment-pins';
import { useComments } from '@/shell/artifact-studio/comments';
import { DetailsTab } from '@/shell/artifact-studio/details-tab';
import { domInspectorSlot } from '@/shell/artifact-studio/dom-inspector';
import { InterruptedSwap } from '@/shell/artifact-studio/interrupted-swap';
import type { PickResult } from '@/shell/artifact-studio/pick-result';
import { pickRenderer } from '@/shell/artifact-studio/renderers';
import { useSendTo } from '@/shell/artifact-studio/send-to';
import { SessionTab } from '@/shell/artifact-studio/session-tab';
import { type Mode, SCREENS, type Screen, StudioBar } from '@/shell/artifact-studio/studio-bar';
import { StudioCommentMode } from '@/shell/artifact-studio/studio-comment-mode';
import { StudioNotice } from '@/shell/artifact-studio/studio-notice';
import { StudioPromoteDialog } from '@/shell/artifact-studio/studio-promote-dialog';
import { StudioSourceEditor } from '@/shell/artifact-studio/studio-source-editor';
import { StudioTextEditMode } from '@/shell/artifact-studio/studio-text-edit-mode';
import { UnplacedEdits, useUnplacedEdits } from '@/shell/artifact-studio/unplaced-edits';
import { usePageText } from '@/shell/artifact-studio/use-page-text';
import { useWide } from '@/shell/artifact-studio/use-wide';
import { useVersions, VersionStrip } from '@/shell/artifact-studio/version-strip';
import { useMayNot } from '@/shell/automations/use-access';
import { useTerminalStore } from '@/terminal/session-store';
import { FileNotices } from '@/viewer/editing/file-notices';
import { useTextDocument } from '@/viewer/editing/use-text-document';

/** Pages carry their pictures inside them, so they get past the text editor's
 *  limit. A browser can save up to 16 MB. */
const MAX_BYTES = 10 * 1024 * 1024;
/** Narrower than this, the page and the tabs take turns. */
const BESIDE_FROM = 760;

type TabId = 'session' | 'code' | 'parts' | 'details';

interface StudioLoupeProps {
	path: string;
	paneId: string;
}

export function StudioLoupe({ path, paneId }: StudioLoupeProps) {
	useRecordRecentArtifact(path);
	const mayNot = useMayNot();
	const mayNotEdit = mayNot('fs_write');

	// It reads as "viewing" until something is changed, so that what an agent
	// saves meanwhile simply shows.
	const doc = useTextDocument({ path, paneId, keep: true, maxBytes: MAX_BYTES });
	const { dirty, save } = doc;
	const source = dirty || !doc.blocked ? doc.draft : doc.viewText;
	const [typing, setTyping] = useState(false);
	const unplaced = useUnplacedEdits(path);
	const onPage = usePageText(path, doc, typing);
	const edit = (next: string) => {
		if (doc.blocked) return;
		doc.startEdit();
		doc.setDraft(next);
	};
	const { mode: editing, busy, startEdit, finishEdit } = doc;
	const settled = editing === 'edit' && !dirty && !typing && busy === null;
	useEffect(() => {
		if (settled) finishEdit();
	}, [settled, finishEdit]);
	useEffect(() => {
		if (typing) startEdit();
	}, [typing, startEdit]);
	// Edits from before: another tab, a restart.
	const loaded = doc.load.kind === 'ready';
	const [broughtBack, setBroughtBack] = useState(false);
	const dirtyRef = useRef(dirty);
	dirtyRef.current = dirty;
	useEffect(() => setBroughtBack(loaded && dirtyRef.current), [loaded]);
	useEffect(() => {
		if (!dirty) setBroughtBack(false);
	}, [dirty]);
	const notKept = useNotKept((s) => s[sessionKey(path, paneId)] === true);
	const held = useEditingStore(
		(s) => doc.blocked !== null && s.sessions[sessionKey(path, paneId)]?.stash !== undefined
	);

	const [mode, setMode] = useState<Mode>('look');
	const [screen, setScreen] = useState<Screen>('desktop');
	const [tab, setTab] = useState<TabId>('session');
	const [showTabs, setShowTabs] = useState(false);
	const [splitOpen, setSplitOpen] = useState(false);
	const [pick, setPick] = useState<{ pick: PickResult; at: { x: number; y: number } } | null>(null);
	const { box, wide } = useWide(BESIDE_FROM);
	const theirs = dirty && doc.conflict?.kind === 'changed' ? doc.conflict.theirs : null;
	const [pagesAsked, setPagesAsked] = useState(false);
	const both = pagesAsked && theirs !== null;
	const { anew } = onPage;
	const wasBoth = useRef(false);
	useEffect(() => {
		if (theirs === null) setPagesAsked(false);
		// The page itself is on screen again, without what was typed on it.
		if (wasBoth.current && !both) anew();
		wasBoth.current = both;
	}, [theirs, both, anew]);

	const comments = useComments(path);
	const sending = useSendTo(path, paneId);
	const [picked, setPicked] = useState<number | null>(null);
	const [missing, setMissing] = useState<number[]>([]);
	const versions = useVersions(path);

	// A terminal shown in here goes back to its own pane when this closes.
	useEffect(
		() => () => {
			const { tabs, detachFromStudio } = useTerminalStore.getState();
			for (const t of tabs) {
				if (t.owner.kind === 'studio' && t.owner.paneId === paneId) detachFromStudio(t.id);
			}
		},
		[paneId]
	);

	// As written, not as the schema reads it: that leaves out what it doesn't
	// know, and saving the form would then delete it from the file.
	const manifest = useMemo<ArtifactManifest | null>(() => {
		const json = extractManifestJson(source);
		if (!json) return null;
		try {
			const parsed: unknown = JSON.parse(json);
			return parsed && typeof parsed === 'object' ? (parsed as ArtifactManifest) : null;
		} catch {
			return null;
		}
	}, [source]);

	// The command is kept by id alone, and the last to register wins: with two
	// studios open, ⌘S belongs to the one that has focus.
	const [focusWithin, setFocusWithin] = useState(false);
	const handleFocusWithinCapture = useCallback(() => setFocusWithin(true), []);
	const handleBlurWithinCapture = useCallback((e: FocusEvent<HTMLDivElement>) => {
		if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusWithin(false);
	}, []);
	useCommands({ 'studio.loupe-save': () => void save() }, { enabled: focusWithin });

	const Renderer = useMemo(() => pickRenderer(path).Component, [path]);

	if (doc.load.kind !== 'ready') {
		return (
			<div className="flex h-full w-full items-center justify-center p-6 text-[13px] text-muted-foreground">
				{doc.load.kind === 'error' ? (
					<p role="alert" className="[overflow-wrap:anywhere]">
						Couldn’t open this page: {doc.load.message}
					</p>
				) : (
					'Loading…'
				)}
			</div>
		);
	}

	const panes = usePaneStore.getState();
	const openHere = (to: string) =>
		panes.replaceActiveViewAndPushHistory(paneId, {
			kind: 'artifact-studio',
			path: to,
			density: 'loupe',
			attachedTerminalId: sending.linked ?? undefined,
		});
	const other = versions.versions.find((v) => pathKey(v.path) !== pathKey(path));
	const parts = domInspectorSlot(paneId, path);
	const tabs: { id: TabId; label: string }[] = [
		{ id: 'session', label: sending.to.kind === 'session' ? sending.to.name : 'Comments' },
		{ id: 'code', label: 'Code' },
		...(parts === undefined ? [] : [{ id: 'parts' as const, label: 'Page parts' }]),
		{ id: 'details', label: 'Details' },
	];
	const showPicked = (id: number | null) => {
		setPicked(id);
		if (id === null) return;
		setTab('session');
		setShowTabs(true);
	};

	const page = (
		<div className="h-full w-full overflow-auto bg-[var(--bg-sunken)]">
			<div
				data-screen={screen}
				className={
					screen === 'desktop'
						? 'relative h-full w-full'
						: 'relative mx-auto h-full border-x border-border'
				}
				style={{ width: SCREENS[screen].width ?? undefined }}
			>
				<Renderer
					path={path}
					paneId={paneId}
					density="loupe"
					source="pane"
					unsaved={onPage.unsaved}
				/>
				<CommentPins
					key={path}
					comments={comments.all ?? []}
					paneId={paneId}
					picked={picked}
					onPick={showPicked}
					onMissing={setMissing}
				/>
				{mode === 'comment' && (
					<StudioCommentMode
						key={path}
						paneId={paneId}
						onPick={(result, at) => setPick({ pick: result, at })}
					/>
				)}
				{mode === 'text' && !doc.blocked && (
					<StudioTextEditMode
						key={path}
						paneId={paneId}
						source={source}
						onEdit={(next) => {
							onPage.typed(next);
							edit(next);
						}}
						onTyping={setTyping}
						onUnplaced={unplaced.set}
					/>
				)}
			</div>
		</div>
	);
	const rail = (
		<div className="flex h-full min-h-0 flex-col bg-[var(--bg-surface)]">
			<TabStrip
				label="About this page"
				className="shrink-0 border-b border-border"
				activeIdx={tabs.findIndex((t) => t.id === tab)}
				count={tabs.length}
				onSwitch={(i) => tabs[i] && setTab(tabs[i].id)}
			>
				{tabs.map((t, i) => (
					<Tab
						key={t.id}
						index={i}
						active={tab === t.id}
						label={
							<span className="font-sans text-[13px] normal-case tracking-normal">{t.label}</span>
						}
						variant="rail"
						className="px-3 py-2.5 font-sans"
						onActivate={() => setTab(t.id)}
					/>
				))}
			</TabStrip>
			<div className="min-h-0 flex-1">
				{tab === 'session' && (
					<SessionTab
						path={path}
						paneId={paneId}
						comments={comments}
						sending={sending}
						picked={picked}
						missing={missing}
						onPick={showPicked}
					/>
				)}
				{tab === 'code' && (
					<StudioSourceEditor
						value={source}
						onChange={edit}
						blocked={doc.blocked ?? mayNotEdit}
						// Locked while the text about to be put here is read.
						readOnly={busy === 'cancel' || busy === 'load-theirs'}
					/>
				)}
				{tab === 'parts' && parts}
				{tab === 'details' && (
					<DetailsTab
						path={path}
						mainPath={versions.versions.find((v) => v.isCanonical)?.path ?? path}
						file={versions.versions.find(
							(v) => versions.known && pathKey(v.path) === pathKey(path)
						)}
						now={sending.now}
						manifest={manifest}
						mayNotEdit={doc.blocked ?? mayNotEdit}
						onChange={(next) => edit(writeManifestIntoHtml(source, next))}
					/>
				)}
			</div>
		</div>
	);

	return (
		<div
			ref={box}
			className="flex h-full w-full flex-col bg-background"
			{...focusMarkerProps('loupe')}
			data-pane-id={paneId}
			data-testid="studio"
			onFocusCapture={handleFocusWithinCapture}
			onBlurCapture={handleBlurWithinCapture}
		>
			<StudioBar
				mode={mode}
				onMode={(m) => {
					setMode(m);
					setShowTabs(false);
				}}
				mayNot={{ comment: mayNot('comment_create'), text: doc.blocked ?? mayNotEdit }}
				screen={screen}
				onScreen={setScreen}
				unsaved={dirty}
				saving={busy === 'save'}
				onSave={() => void save()}
				onCompare={
					other
						? () =>
								panes.replaceActiveViewAndPushHistory(paneId, {
									kind: 'artifact-studio',
									path,
									density: 'compare',
									vs: other.path,
								})
						: null
				}
				more={[
					{ label: 'Show in files', run: () => panes.revealPath(path) },
					{ label: 'Copy path', run: () => void copyText(path) },
					{
						label: 'Split into files…',
						run: () => setSplitOpen(true),
						not: mayNotEdit ?? (dirty ? 'Save your edits first' : null),
					},
					null,
					{
						label: 'Show the page alone',
						run: () => panes.replaceActiveViewAndPushHistory(paneId, { kind: 'artifact', path }),
					},
				]}
				panel={wide ? null : { open: showTabs, toggle: () => setShowTabs((v) => !v) }}
			/>
			<FileNotices
				path={path}
				doc={doc}
				asking={dirty || typing}
				pages={{ shown: both, toggle: () => setPagesAsked((v) => !v) }}
			/>
			{doc.saveState.kind === 'error' && (
				<StudioNotice
					state="studio-save-error"
					tone="error"
					actions={[{ label: 'Try again', run: () => void save(), disabled: busy !== null }]}
				>
					Couldn’t save: {doc.saveState.message}. Your edits are still here.
				</StudioNotice>
			)}
			{doc.blocked && (dirty || held) && (
				<StudioNotice
					state="studio-blocked"
					actions={[
						{
							label: 'Discard my edits',
							run: () => void doc.cancel(),
							disabled: busy !== null,
							personOnly: true,
						},
					]}
				>
					{doc.blocked}
				</StudioNotice>
			)}
			{broughtBack && dirty && !doc.conflict && (
				<StudioNotice state="studio-brought-back">Your unsaved edits are back.</StudioNotice>
			)}
			{notKept && dirty && (
				<StudioNotice state="studio-not-kept">
					There’s no room to keep these edits if Ikenga closes. Save them soon.
				</StudioNotice>
			)}
			<InterruptedSwap found={versions} />
			<UnplacedEdits edits={unplaced.edits} onDismiss={(id) => unplaced.set(id, null)} />
			<div className="min-h-0 flex-1 overflow-hidden">
				{theirs !== null && both ? (
					<BothPages path={path} paneId={paneId} wide={wide} theirs={theirs} mine={doc.draft} />
				) : (
					<PanelGroup direction="horizontal" autoSaveId="studio-page">
						{/* Both stay mounted in a narrow pane: hiding the page would lose
					    what is being typed in it. */}
						<Panel
							id="page"
							order={1}
							defaultSize={66}
							minSize={30}
							className={!wide && showTabs ? 'hidden' : undefined}
							style={wide ? undefined : { flex: '1 1 100%' }}
						>
							{page}
						</Panel>
						<PanelResizeHandle
							className={
								wide
									? 'w-px bg-border outline-none hover:bg-[var(--edge)] focus-visible:bg-ring'
									: 'hidden'
							}
						/>
						<Panel
							id="about"
							order={2}
							defaultSize={34}
							minSize={22}
							className={!wide && !showTabs ? 'hidden' : undefined}
							style={wide ? undefined : { flex: '1 1 100%' }}
						>
							{rail}
						</Panel>
					</PanelGroup>
				)}
			</div>
			<VersionStrip path={path} found={versions} mayNotWrite={mayNotEdit} onPick={openHere} />
			<StudioPromoteDialog
				open={splitOpen}
				onOpenChange={setSplitOpen}
				path={path}
				source={source}
				manifest={manifest}
			/>
			{pick && (
				<CommentCard
					{...pick}
					path={path}
					paneId={paneId}
					onClose={(made) => {
						setPick(null);
						if (made) setMode('look');
					}}
				/>
			)}
		</div>
	);
}
