// The Companion's body: one session, the one that is selected. In order: its
// open request, what it has cost, the files it changed, its last tools; then
// everything else about it under Details, closed.
//
// A figure an engine doesn't report reads "—" with the reason, never zero.
//
// ADR-021: state, never replies. Tool rows name the command or file, not
// what came back.

import { ChevronRight, Copy, MoreHorizontal } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { cn } from '@/components/ui/utils';
import { usePaneStore } from '@/lib/panes/pane-store';
import { askOf, requestSentence } from '@/lib/queries/needs-you';
import type { NotificationRow, SeatView } from '@/lib/tauri-cmd';
import { mountText } from '@/shell/chi-board/board-model';
import {
	buttonKind,
	DONE,
	PanelButton,
	RequestText,
	SENDING,
	TimeLeft,
} from '@/shell/notifications/needs-you-row';
import { useAnswers } from '@/shell/notifications/use-answers';
import { CostHud } from '@/terminal/cost-hud';
import { MissionControl } from '@/terminal/mission-control';
import {
	loadEarlierEvents,
	NO_LOG,
	type SessionLog,
	useSessionLogStore,
} from '@/terminal/session-log';
import { ToolCallFeed } from '@/terminal/tool-call-feed';
import { useCompanionStore } from './companion-store';
import { PermissionCard, usePermissionKeys } from './permission-cards';
import {
	copyText,
	openSeatForm,
	openSeatScratchpad,
	seatConversation,
	selectSeat,
	selectSession,
	showSessionList,
} from './seat-actions';
import {
	atName,
	engineName,
	engineResumeFlag,
	holdText,
	iykeSendToSeat,
	iykeSendToTerminal,
	padText,
	seatSessionRef,
} from './seat-model';
import { formatSeatTime } from './seat-notice';
import { IykeLine, useConversationMount, useMount } from './seat-rail';
import type { SeatRoster, UnseatedSession } from './seat-roster';
import { sessionName, useSessionFiguresStore } from './seat-sessions';
import { SeatVacantPanel } from './seat-vacant-panel';
import { byUrgency, type SessionState, type SessionStates, shortly } from './session-state';

/** What is selected, with everything the panel needs to know about it. */
export interface Subject {
	key: string;
	/** Terminal id or run id its figures and events are filed under. */
	ref: string | null;
	name: string;
	engineId: string | null;
	seat?: SeatView;
	session?: UnseatedSession;
	/** It is a conversation: no hooks or statusline, so nothing is filed here. */
	conversation?: boolean;
	/** The folder its paths are shown from, when neither of the above has it. */
	root?: string;
}

const NOBODY: Subject = { key: '', ref: null, name: '', engineId: null };

export function useSubject(roster: SeatRoster): Subject | null {
	const sel = useCompanionStore((s) => s.railSelection);
	if (!sel) return null;
	if (sel.kind === 'seat') {
		const seat = roster.seats.find((s) => s.id === sel.seat_id);
		if (!seat) return null;
		return {
			key: `seat:${seat.id}`,
			ref: seatSessionRef(seat),
			name: atName(seat.name),
			engineId: seat.engine_id,
			seat,
			conversation: Boolean(seatConversation(seat)),
		};
	}
	const session = roster.unseated.find((u) => u.id === sel.session_id);
	return {
		key: `session:${sel.session_id}`,
		ref: sel.session_id,
		name: sessionName(sel.session_id),
		engineId: session?.engineId ?? null,
		session,
	};
}

// ─── Parts ──────────────────────────────────────────────────────────────────

function Part({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section
			aria-label={title}
			className="flex flex-col gap-1.5 border-t border-border-soft px-4 py-3.5"
		>
			<h3 className="text-[13px] font-semibold text-foreground">{title}</h3>
			{children}
		</section>
	);
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
	return (
		<div className="flex min-w-0 items-baseline justify-between gap-3 text-[13px]">
			<span className="shrink-0 text-muted-foreground">{name}</span>
			<span className="min-w-0 truncate text-right text-foreground">{children}</span>
		</div>
	);
}

const NOTE = 'text-xs text-muted-foreground [overflow-wrap:anywhere]';

/** Whether this engine's hooks and statusline reach the app. */
const reports = ({ engineId, conversation }: Subject) =>
	engineId === 'claude-code' && !conversation;

function silence({ engineId, conversation }: Subject, what: string): string {
	if (conversation) return `A conversation doesn’t report ${what} here.`;
	return engineId === 'claude-code'
		? `${engineName(engineId)} hasn’t reported ${what} yet.`
		: `${engineName(engineId)} doesn’t report ${what}.`;
}

/** One request nobody here holds a card for: asked in its terminal, or by an
 *  engine that waits on the app. Answered like in the Needs you panel. */
function Request({
	row,
	now,
	answers,
}: {
	row: NotificationRow;
	now: number;
	answers: ReturnType<typeof useAnswers>;
}) {
	const ask = askOf(row);
	const outcome = answers.outcomeOf(row);
	const buttons = answers.buttonsFor(row, now);
	const blocked = answers.blockedReason(row, now);
	const failed = row.kind === 'run_failed';
	const sentence = failed ? row.title : requestSentence(row).replace(/^is /, '');
	return (
		<div
			data-request={row.id}
			className={cn(
				'flex flex-col gap-2 rounded-[var(--radius-lg)] border p-3.5',
				failed
					? 'border-[var(--danger-mark)] bg-[var(--danger-wash)]'
					: 'border-[var(--achievement-mark)] bg-[var(--achievement-wash)]'
			)}
		>
			<p className="text-[13px] font-semibold text-foreground">
				{sentence.charAt(0).toUpperCase() + sentence.slice(1)}
			</p>
			{failed ? (
				row.body && <p className={NOTE}>{row.body}</p>
			) : (
				<RequestText text={ask?.text || row.body || row.title} />
			)}
			{ask?.clipped && (
				<p className="text-xs text-[var(--danger-text)]">
					This request is too long to show whole. Read the rest in its session before you allow it.
				</p>
			)}
			{ask?.says && <p className={NOTE}>Claude says: {ask.says}</p>}
			{blocked && <p className="text-xs text-foreground">{blocked}</p>}
			{!blocked && buttons.some((b) => b.id === 'allow') && <TimeLeft row={row} now={now} />}
			{outcome?.state === 'refused' && (
				<p role="alert" className="text-xs text-[var(--danger-text)]">
					Not done: {outcome.message}
				</p>
			)}
			{outcome && outcome.state !== 'refused' ? (
				<p role="status" className="flex h-8 items-center text-[13px] text-muted-foreground">
					{outcome.state === 'sending' ? SENDING[outcome.decision] : DONE[outcome.decision]}
				</p>
			) : (
				<div className="flex flex-wrap gap-2">
					{buttons.map((b, i) => (
						<PanelButton
							key={b.id}
							// Its terminal is the only place to answer: that is the main act.
							kind={buttons.length === 1 ? 'primary' : buttonKind(b, i, buttons)}
							onClick={() => void answers.act(row, b.id)}
						>
							{b.label}
						</PanelButton>
					))}
				</div>
			)}
		</div>
	);
}

/**
 * The session's open requests. One the app holds has a card (Allow once,
 * Always for this project, Deny, a moment to undo); the rest are answered as
 * in the Needs you panel. A request is one or the other, never both.
 */
export function Requests({
	subject,
	state,
	now,
}: {
	subject: Subject;
	state: SessionState;
	now: number;
}) {
	const all = useCompanionStore((s) => s.permissions);
	const mine = all.filter((c) => c.sessionId === subject.ref || !c.sessionId);
	// Answered ones step aside, except the last, whose outcome may need reading.
	const settled = mine.find((c) => c.status === 'resolved');
	const cards = mine.filter((c) => c.status !== 'resolved' || c === settled);
	const held = new Set(mine.map((c) => c.id));
	const rows = [...state.requests, ...(state.failure ? [state.failure] : [])].filter((r) => {
		const id = (r.action as { requestId?: unknown } | null)?.requestId;
		return typeof id !== 'string' || !held.has(id);
	});
	const answers = useAnswers({ rows });
	usePermissionKeys(cards);
	const askFor = (id: string) => {
		const row = state.requests.find(
			(r) => (r.action as { requestId?: unknown } | null)?.requestId === id
		);
		return row ? askOf(row) : null;
	};
	if (cards.length === 0 && answers.rows.length === 0) return null;
	return (
		<section aria-label="Its request" className="flex flex-col gap-2 px-4 pb-3.5">
			{cards.map((card) => (
				<PermissionCard
					key={card.id}
					card={card}
					text={askFor(card.id)?.text ?? null}
					clipped={askFor(card.id)?.clipped}
				/>
			))}
			{answers.rows.map((row) => (
				<Request key={row.id} row={row} now={now} answers={answers} />
			))}
		</section>
	);
}

function ThisSession({ subject }: { subject: Subject }) {
	const snap = useSessionFiguresStore((s) => (subject.ref ? s.snaps[subject.ref] : undefined));
	const ms = snap?.cost?.total_duration_ms;
	const cost = snap?.cost?.total_cost_usd;
	const used = snap?.context_window?.used_percentage;
	const facts = [
		{ name: 'Time', value: ms == null ? null : ms < 60_000 ? 'under a minute' : shortly(ms) },
		{ name: 'Cost', value: cost == null ? null : `$${cost.toFixed(2)}` },
		{ name: 'Context used', value: used == null ? null : `${Math.round(used)}%` },
	];
	const missing = facts.filter((f) => f.value === null).map((f) => f.name.toLowerCase());
	return (
		<Part title="This session">
			{facts.map((f) => (
				<Fact key={f.name} name={f.name}>
					{f.value ?? '—'}
				</Fact>
			))}
			{missing.length > 0 && (
				<p className={NOTE}>
					{silence(
						subject,
						missing.length === 1
							? missing[0]!
							: `${missing.slice(0, -1).join(', ')} or ${missing[missing.length - 1]}`
					)}
				</p>
			)}
		</Part>
	);
}

/** What changes how you'd treat this seat: someone else holds it, a text is
 *  waiting to be sent, or it can't be picked up after a restart. */
function Notices({ seat }: { seat: SeatView }) {
	const held = holdText(seat.hold, formatSeatTime);
	const flag = engineResumeFlag(seat.engine_resume);
	const lines = [
		held && `${held.charAt(0).toUpperCase()}${held.slice(1)}.`,
		seat.queued &&
			`A text has waited since ${formatSeatTime(seat.queued.since)}. It sends when the run finishes.`,
		flag && `${engineName(seat.engine_id)}: ${flag}.`,
	].filter(Boolean);
	if (lines.length === 0) return null;
	return (
		<ul
			data-seat-notices=""
			className="flex flex-col gap-1 border-t border-border-soft px-4 py-2.5"
		>
			{lines.map((line) => (
				<li key={line as string} className="text-xs text-foreground">
					{line}
				</li>
			))}
		</ul>
	);
}

const MOST_FILES = 6;
const MOST_TOOLS = 5;

function relative(path: string, root: string | null | undefined): string {
	const base = root?.replace(/[\\/]+$/, '');
	return base && path.startsWith(base) ? path.slice(base.length + 1) : path;
}

function ChangedFiles({ subject, log }: { subject: Subject; log: SessionLog }) {
	const [all, setAll] = useState(false);
	const root = subject.seat?.session?.cwd ?? subject.session?.cwd ?? subject.root;
	const shown = all ? log.files : log.files.slice(0, MOST_FILES);
	return (
		<Part title="Changed files">
			{log.files.length === 0 && (
				<p className={NOTE}>{reports(subject) ? 'None so far.' : silence(subject, 'its edits')}</p>
			)}
			{shown.length > 0 && (
				<ul className="flex flex-col">
					{shown.map((f) => (
						<li key={f.path}>
							<button
								type="button"
								title={
									f.lines
										? `${f.path}: lines its edits added and removed`
										: `${f.path}: written whole`
								}
								onClick={() => {
									const { focusedId, addTab } = usePaneStore.getState();
									addTab(focusedId, { kind: 'artifact', path: f.path });
								}}
								className="-mx-1.5 flex w-[calc(100%+12px)] items-baseline gap-2.5 rounded-[var(--radius-sm)] px-1.5 py-1 text-left font-mono text-xs outline-none hover:bg-[var(--bg-raised)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
							>
								<span className="w-14 shrink-0 text-muted-foreground">
									{f.lines ? `+${f.lines.added} −${f.lines.removed}` : 'written'}
								</span>
								<span className="min-w-0 truncate text-foreground [direction:rtl]">
									<bdi>{relative(f.path, root)}</bdi>
								</span>
							</button>
						</li>
					))}
				</ul>
			)}
			{log.files.length > MOST_FILES && (
				<PanelButton kind="quiet" className="self-start" onClick={() => setAll((v) => !v)}>
					{all ? 'Show fewer' : `Show all ${log.files.length}`}
				</PanelButton>
			)}
		</Part>
	);
}

const TOOL_VERBS: Record<string, string> = {
	Bash: 'Run',
	PowerShell: 'Run',
	MultiEdit: 'Edit',
	NotebookEdit: 'Edit',
	Grep: 'Search',
	Glob: 'Find',
	WebFetch: 'Fetch',
	WebSearch: 'Search',
};

export function RecentTools({ subject, log }: { subject: Subject; log: SessionLog }) {
	const root = subject.seat?.session?.cwd ?? subject.session?.cwd ?? subject.root;
	return (
		<Part title="Recent tools">
			{log.tools.length === 0 && (
				<p className={NOTE}>{reports(subject) ? 'None so far.' : silence(subject, 'its tools')}</p>
			)}
			<ul className="flex flex-col gap-1.5">
				{log.tools.slice(0, MOST_TOOLS).map((t) => (
					<li key={t.id} className="flex items-baseline gap-2.5 font-mono text-xs">
						<span className="w-14 shrink-0 truncate text-muted-foreground" title={t.tool}>
							{TOOL_VERBS[t.tool] ?? t.tool}
						</span>
						<span className="min-w-0 flex-1 truncate text-foreground" title={t.subject}>
							{relative(t.subject, root)}
						</span>
						<span
							className={cn(
								'shrink-0 font-sans',
								t.status === 'failed' ? 'text-[var(--danger-text)]' : 'text-muted-foreground'
							)}
						>
							{t.status}
						</span>
					</li>
				))}
			</ul>
		</Part>
	);
}

/** Everything that isn't needed at a glance: where it is, its address and
 *  scratchpad, the full tool feed, model and limits, and every run. */
function Details({ subject, draft }: { subject: Subject; draft: string }) {
	const [open, setOpen] = useState(false);
	const { seat, ref } = subject;
	const terminalId = seat ? (seat.session?.kind === 'terminal' ? ref : null) : ref;
	const { conversation } = subject;
	const terminalMount = useMount(terminalId);
	const conversationMount = useConversationMount(conversation ? ref : null);
	const mount = conversation ? conversationMount : terminalMount;
	const isRun = seat?.session?.kind === 'run' && !conversation;
	return (
		<section aria-label="Details" className="border-t border-border-soft">
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen((v) => !v)}
				className="flex h-11 w-full items-center gap-1.5 px-4 text-[13px] font-semibold text-foreground outline-none hover:bg-[var(--bg-raised)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
			>
				<ChevronRight
					aria-hidden="true"
					className={cn('h-3.5 w-3.5 text-muted-foreground', open && 'rotate-90')}
				/>
				Details
			</button>
			{open && (
				<>
					<div className="flex flex-col gap-1.5 px-4 pb-3.5">
						<Fact name="Where">
							{mountText(mount, { isRun, vacant: seat?.status === 'vacant' }).long}
						</Fact>
						{seat && (
							<>
								<div className="flex min-w-0 items-center justify-between gap-3 text-[13px]">
									<span className="shrink-0 text-muted-foreground">Scratchpad</span>
									<button
										type="button"
										onClick={() => openSeatScratchpad(seat)}
										title={`Open scratchpad ${seat.address}`}
										className="min-w-0 truncate rounded-[var(--radius-xs)] font-mono text-xs text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
									>
										{seat.address}
									</button>
								</div>
								<p className={cn(NOTE, 'text-right')}>{padText(seat)}</p>
							</>
						)}
					</div>
					<section aria-label="Model and limits" className="border-t border-border-soft">
						<CostHud key={ref ?? 'none'} sessionId={ref} />
					</section>
					<section aria-label="Every tool call" className="h-72 border-b border-border-soft">
						<ToolCallFeed key={ref ?? 'none'} sessionId={ref} />
					</section>
					{/* `embedded`: MissionControl drops its own dispatcher and sample
					    figures, so the box below stays the Companion's one input. */}
					<section aria-label="Runs" className="max-h-72 overflow-hidden">
						<MissionControl embedded />
					</section>
					{(seat || ref) && (
						<IykeLine
							cmd={seat ? iykeSendToSeat(seat.name, draft) : iykeSendToTerminal(ref!, draft)}
						/>
					)}
				</>
			)}
		</section>
	);
}

// ─── The panel ──────────────────────────────────────────────────────────────

/** Name, engine and task: who the rest of the panel is about. */
export function SubjectHeader({
	subject,
	state,
	onMenu,
	children,
}: {
	subject: Subject | null;
	state: SessionState | null;
	onMenu: (x: number, y: number) => void;
	/** The Companion's own controls. */
	children: ReactNode;
}) {
	return (
		<header className="flex shrink-0 flex-col gap-1 pb-3 pl-4 pr-2 pt-2">
			<div className="flex h-8 items-center gap-1.5">
				<h2
					className={cn(
						'min-w-0 truncate text-[15px] text-foreground',
						subject?.seat ? 'font-mono font-medium' : 'font-semibold'
					)}
				>
					{subject?.name ?? 'Chi'}
				</h2>
				{subject?.seat && (
					<button
						type="button"
						aria-label={`Copy address ${subject.name}`}
						title="Copy address"
						onClick={() => copyText(subject.name, `Copied ${subject.name}`)}
						className={ICON}
					>
						<Copy aria-hidden="true" className="h-3.5 w-3.5" />
					</button>
				)}
				<span className="flex-1" />
				{subject && (
					<>
						<span className="shrink-0 text-[13px] text-muted-foreground">
							{engineName(subject.engineId)}
						</span>
						{(subject.seat || subject.session) && (
							<button
								type="button"
								aria-haspopup="menu"
								aria-label={`More about ${subject.name}`}
								title={`More about ${subject.name}`}
								onClick={(e) => {
									const r = e.currentTarget.getBoundingClientRect();
									onMenu(r.left, r.bottom + 4);
								}}
								className={ICON}
							>
								<MoreHorizontal aria-hidden="true" className="h-4 w-4" />
							</button>
						)}
					</>
				)}
				{children}
			</div>
			{state?.task && state.requests.length === 0 && (
				<p className="line-clamp-2 pr-2 text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
					{state.task}
				</p>
			)}
		</header>
	);
}

export const ICON =
	'grid size-7 shrink-0 place-items-center rounded-[var(--radius-sm)] text-muted-foreground outline-none hover:bg-[var(--bg-raised)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring';

export function SessionPanel({
	roster,
	subject,
	states,
}: {
	roster: SeatRoster;
	subject: Subject | null;
	states: SessionStates;
}) {
	useEffect(() => void loadEarlierEvents(), []);
	const log =
		useSessionLogStore((s) => (subject?.ref ? s.byTerminal[subject.ref] : undefined)) ?? NO_LOG;
	const draft = useCompanionStore((s) => s.draft);

	if (!subject) {
		return (
			<div className="flex min-h-0 flex-1 flex-col items-start gap-3 overflow-y-auto border-t border-border-soft px-4 py-4">
				{/* A request that names no session still has to be answerable. */}
				<div className="-mx-4 w-[calc(100%+32px)]">
					<Requests subject={NOBODY} state={states.of('')} now={states.now} />
				</div>
				<p className="text-[13px] text-muted-foreground">
					Pick a session to see its request, cost, changed files and tools here.
				</p>
				<PanelButton kind="outline" onClick={showSessionList}>
					Choose a session
				</PanelButton>
			</div>
		);
	}
	const { seat, session } = subject;
	const state = states.of(subject.key);
	const vacant = seat?.status === 'vacant';
	// The next one that waits, when it isn't this one.
	const waiting = byUrgency(
		[
			...roster.seats.map((s) => ({ key: `seat:${s.id}`, seat: s, id: '' })),
			...roster.unseated.map((u) => ({ key: `session:${u.id}`, seat: undefined, id: u.id })),
		].filter((r) => r.key !== subject.key),
		states.of
	)[0]!.rows;
	return (
		<div className="min-h-0 flex-1 overflow-y-auto">
			<Requests key={subject.key} subject={subject} state={state} now={states.now} />
			{waiting[0] && (
				<button
					type="button"
					data-waiting-elsewhere={waiting[0].key}
					onClick={() =>
						waiting[0]!.seat ? selectSeat(waiting[0]!.seat) : selectSession(waiting[0]!.id)
					}
					className="w-full border-t border-border-soft px-4 py-2.5 text-left text-[13px] text-[var(--achievement-text)] outline-none hover:bg-[var(--bg-raised)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
				>
					{waiting[0].seat ? atName(waiting[0].seat.name) : sessionName(waiting[0].id)}
					{waiting.length > 1 ? ` and ${waiting.length - 1} more need you` : ' needs you'}
				</button>
			)}
			{seat && <Notices seat={seat} />}
			{vacant && seat ? (
				<SeatVacantPanel seat={seat} />
			) : (
				<>
					{session && (
						<div className="flex flex-col items-start gap-2 border-t border-border-soft px-4 py-3.5">
							<p className={NOTE}>
								It has no seat, so its name goes when it ends. A seat keeps one.
							</p>
							<PanelButton
								kind="outline"
								disabled={!session.engineId || session.status !== 'running'}
								title={
									session.engineId
										? 'Only a running session can be seated'
										: 'A plain shell has no engine to seat'
								}
								onClick={() => openSeatForm({ seatSession: session.id })}
							>
								Seat this session…
							</PanelButton>
						</div>
					)}
					<ThisSession subject={subject} />
					<ChangedFiles key={`f${subject.key}`} subject={subject} log={log} />
					<RecentTools subject={subject} log={log} />
				</>
			)}
			<Details key={`d${subject.key}`} subject={subject} draft={draft} />
		</div>
	);
}
