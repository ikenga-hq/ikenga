// Two versions of a page side by side, and what is different between them.

import { ArrowLeft, ArrowLeftRight, ChevronDown, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import { useEditingStore } from '@/lib/editing/editing-store';
import { usePaneStore } from '@/lib/panes/pane-store';
import { splitPath } from '@/lib/paths/spelling';
import { personOnly } from '@/lib/person-only';
import { errorText, onDay, plural } from '@/lib/work-lists/words';
import { useMayNot } from '@/shell/automations/use-access';
import { useSeatRoster } from '@/shell/companion/seat-roster';
import { useSessionStates } from '@/shell/companion/session-state';
import { hasUnsavedEditsUnder } from '@/shell/explorer/sections/file-ops';
import { DifferenceList } from '../difference-list';
import { usePlaceOf } from '../page-place';
import { InterruptedSwap } from '../interrupted-swap';
import { pickRenderer } from '../renderers';
import { StudioNotice } from '../studio-notice';
import { useFileText } from '../use-file-text';
import { useUnsavedText } from '../use-unsaved-text';
import { useWide } from '../use-wide';
import { useVersions, type VersionEntry, withoutEnding } from '../version-strip';
import { type Swapped, samePath, takeIntoUse, undoSwap } from '../versions-swap';
import { mainOf } from './make-main';

const BESIDE_FROM = 760;
const nameOf = (path: string) => withoutEnding(splitPath(path).name);

export function StudioCompare({ paneId, a, b }: { paneId: string; a: string; b: string }) {
	const replaceView = usePaneStore((s) => s.replaceActiveViewAndPushHistory);
	const found = useVersions(a);
	const { box, wide } = useWide(BESIDE_FROM);
	const roster = useSeatRoster();
	const { of, now } = useSessionStates(roster);
	const working = [
		...roster.seats.map((s) => `seat:${s.id}`),
		...roster.unseated.map((u) => `session:${u.id}`),
	].some((key) => of(key).group === 'working');
	const mayNot = useMayNot();
	const mayNotWrite = mayNot('fs_rename') ?? mayNot('page_copy_keep');
	// Subscribed to for the check below: it reads the same store.
	useEditingStore((s) => s.sessions);
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);
	const [swapped, setSwapped] = useState<Swapped | null>(null);
	const drafts = { a: useUnsavedText(a), b: useUnsavedText(b) };
	const files = { a: useFileText(a), b: useFileText(b) };
	const shown = (s: 'a' | 'b') =>
		drafts[s].text === null ? files[s] : { text: drafts[s].text, problem: null };
	const texts = { a: shown('a'), b: shown('b') };

	const show = (left: string, right: string) =>
		replaceView(paneId, { kind: 'artifact-studio', path: left, density: 'compare', vs: right });
	const open = (path: string) =>
		replaceView(paneId, { kind: 'artifact-studio', path, density: 'loupe' });

	const main = mainOf(a, b);
	const version = main === null ? null : samePath(main, a) ? b : a;
	const place = usePlaceOf(main ?? a);
	const mayDeleteCopies = mayNot('changes_delete_copies') === null;
	const unsaved = [a, b].filter(hasUnsavedEditsUnder).map(nameOf);
	const mayNotSwap =
		mayNotWrite ??
		(unsaved.length > 0
			? `${unsaved.join(' and ')} ${unsaved.length > 1 ? 'have' : 'has'} unsaved edits. Save or discard them first.`
			: null);

	const act = async (what: () => Promise<void>, failed: string) => {
		setBusy(true);
		setProblem(null);
		try {
			await what();
		} catch (e) {
			setProblem(`${failed} ${errorText(e)}`);
		} finally {
			setBusy(false);
			found.refresh();
		}
	};
	const use = () => {
		if (!version || !main || mayNotSwap || busy) return;
		void act(
			async () => setSwapped(await takeIntoUse(version, main, place, mayDeleteCopies)),
			'The names weren’t swapped.'
		);
	};
	const undo = () => {
		if (!swapped || busy) return;
		void act(async () => {
			await undoSwap(swapped);
			setSwapped(null);
		}, 'Not undone.');
	};
	const undoable =
		swapped && [swapped.main, swapped.version].every((p) => samePath(p, a) || samePath(p, b));

	const side = (path: string, where: 'left' | 'right') => {
		const other = where === 'left' ? b : a;
		return (
			<Side
				key={where}
				path={path}
				where={where}
				paneId={paneId}
				inUse={main !== null && samePath(main, path)}
				unsaved={where === 'left' ? drafts.a : drafts.b}
				listed={found.versions.find((v) => samePath(v.path, path))}
				comments={found.openComments?.[path]}
				now={now}
				choices={found.versions.filter((v) => !samePath(v.path, other))}
				onChange={(p) => (where === 'left' ? show(p, b) : show(a, p))}
				onClose={() => open(other)}
				use={version === path ? { run: use, not: mayNotSwap, busy } : null}
			/>
		);
	};
	return (
		<div
			ref={box}
			data-pane-id={paneId}
			data-testid="compare"
			className="flex h-full w-full flex-col bg-background"
		>
			<div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
				<PanelButton kind="quiet" onClick={() => open(a)}>
					<ArrowLeft aria-hidden className="mr-1.5 h-4 w-4" />
					Back to the page
				</PanelButton>
				<span className="flex-1" />
				<PanelButton kind="outline" onClick={() => show(b, a)}>
					<ArrowLeftRight aria-hidden className="mr-1.5 h-4 w-4" />
					Swap sides
				</PanelButton>
			</div>
			<InterruptedSwap found={found} />
			{problem && (
				<StudioNotice
					state="compare-problem"
					tone="error"
					actions={[{ label: 'Dismiss', run: () => setProblem(null) }]}
				>
					{problem}
				</StudioNotice>
			)}
			{undoable && (
				<StudioNotice
					state="compare-swapped"
					actions={[
						{ label: 'Undo', run: undo, disabled: busy, personOnly: true },
						{ label: 'Dismiss', run: () => setSwapped(null) },
					]}
				>
					{nameOf(swapped.main)} is now what {nameOf(swapped.version)} was, and the other way round.
					Comments stay with the name. A copy of the earlier {nameOf(swapped.main)} is kept: see its
					Details.
				</StudioNotice>
			)}
			<div
				className={cn(
					'flex min-h-0 flex-1 flex-col gap-4 p-4',
					// Stacked, they need more height than there is.
					!wide && 'overflow-y-auto'
				)}
			>
				<div
					className={cn(
						'grid gap-4',
						wide ? 'min-h-0 flex-[3] grid-cols-2' : 'shrink-0 auto-rows-[24rem]'
					)}
				>
					{side(a, 'left')}
					{side(b, 'right')}
				</div>
				{version && (
					<p className="shrink-0 text-xs text-muted-foreground">
						“Use this version” swaps the two names, and keeps a copy of the page in use first.
						{working &&
							' An agent is working now. If it is changing this page, wait until it is done: it can still save over the name it knows.'}
					</p>
				)}
				<div className={cn('flex flex-col', wide ? 'min-h-0 flex-[2]' : 'shrink-0')}>
					<Differences {...texts} leftName={nameOf(a)} rightName={nameOf(b)} />
				</div>
			</div>
		</div>
	);
}

function Differences({
	a,
	b,
	leftName,
	rightName,
}: Record<'a' | 'b', ReturnType<typeof useFileText>> & { leftName: string; rightName: string }) {
	const problem = a.problem ?? b.problem;
	if (problem) {
		return (
			<p role="alert" className="text-[13px] text-foreground">
				Couldn’t compare them: {problem}
			</p>
		);
	}
	if (a.text === null || b.text === null) {
		return <p className="text-[13px] text-muted-foreground">Comparing…</p>;
	}
	return <DifferenceList left={a.text} right={b.text} leftName={leftName} rightName={rightName} />;
}

function Side({
	path,
	where,
	paneId,
	inUse,
	unsaved,
	listed,
	comments,
	now,
	choices,
	onChange,
	onClose,
	use,
}: {
	path: string;
	where: 'left' | 'right';
	paneId: string;
	inUse: boolean;
	unsaved: ReturnType<typeof useUnsavedText>;
	listed: VersionEntry | undefined;
	comments: number | undefined;
	now: number;
	choices: readonly VersionEntry[];
	onChange: (path: string) => void;
	onClose: () => void;
	/** For a version of the page in use. */
	use: { run: () => void; not: string | null; busy: boolean } | null;
}) {
	const { Component } = pickRenderer(path);
	const { text } = unsaved;
	const page = useMemo(() => ({ text }), [text]);
	const facts = [
		text !== null && 'With your unsaved edits',
		unsaved.elsewhere && 'As saved: it has unsaved edits in another pane',
		inUse && 'In use',
		listed && listed.modifiedMs > 0 && `Changed ${onDay(listed.modifiedMs, now)}`,
		comments ? plural(comments, 'open comment') : null,
	].filter(Boolean);
	return (
		<section aria-label={`On the ${where}`} className="flex min-h-0 min-w-0 flex-col gap-2">
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<div className="min-w-0 flex-1">
					<h2 className="truncate text-sm font-semibold text-foreground" title={path}>
						{nameOf(path)}
					</h2>
					<p className="truncate text-xs text-muted-foreground">{facts.join('. ')}</p>
				</div>
				{use && (
					<PanelButton
						{...personOnly}
						kind="outline"
						disabled={use.busy}
						aria-disabled={use.not !== null}
						title={use.not ?? undefined}
						onClick={use.run}
					>
						{use.busy ? 'Swapping…' : 'Use this version'}
					</PanelButton>
				)}
				{choices.length > 1 && (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<PanelButton kind="quiet" aria-label={`Change the version on the ${where}`}>
								Change
								<ChevronDown aria-hidden className="ml-1 h-4 w-4" />
							</PanelButton>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="text-[13px]">
							<DropdownMenuRadioGroup value={path} onValueChange={onChange}>
								{choices.map((v) => (
									<DropdownMenuRadioItem key={v.path} value={v.path}>
										{withoutEnding(v.name)}
									</DropdownMenuRadioItem>
								))}
							</DropdownMenuRadioGroup>
						</DropdownMenuContent>
					</DropdownMenu>
				)}
				<PanelButton kind="quiet" aria-label={`Close ${nameOf(path)}`} onClick={onClose}>
					<X aria-hidden className="h-4 w-4" />
				</PanelButton>
			</div>
			{use?.not && <p className="text-xs text-muted-foreground">{use.not}</p>}
			<div className="min-h-0 flex-1 overflow-hidden rounded-[var(--radius-md)] border border-border bg-[var(--bg-sunken)]">
				<Component path={path} paneId={paneId} density="compare" source="pane" unsaved={page} />
			</div>
		</section>
	);
}
