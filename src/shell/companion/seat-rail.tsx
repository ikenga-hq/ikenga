// The Chi sidebar's session list: every seat, then every session with no
// seat, grouped by whether it needs you, is working, or is quiet. It draws
// `useSeatRoster()` read through `session-state.ts`, like the seat board.
//
//   click / ↵    show it in the Companion and open its terminal (one that is
//                popped out stays in its own window)
//   ↑ ↓ Home End move and show, without opening (one tab stop)
//   drag         onto a pane: centre mounts it as a tab, an edge splits
//   right / ⋯    the seat menu
//   F2 rename · Delete remove (confirms) · Shift+F10 / ContextMenu menu
//
// None of these change where instructions go; *Make dispatch target* does.
//
// ADR-021: rows carry state and the user's own words, never model output.

import {
	AppWindow,
	Copy,
	Inbox,
	LayoutGrid,
	Lock,
	MoreHorizontal,
	Plus,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '@/components/ui/utils';
import { useDragState } from '@/lib/panes/drag-state';
import { usePaneStore } from '@/lib/panes/pane-store';
import { beginPointerDrag } from '@/lib/panes/pointer-drag';
import { runCommand } from '@/lib/keymap/commands';
import { invalidateSeats, UI_SEAT_CLIENT } from '@/lib/queries/seats';
import { type CompanionTarget, useShellStore } from '@/lib/shell/shell-store';
import type { SeatView } from '@/lib/tauri-cmd';
import { useDetachedSurfaces } from '@/lib/window/detached-surfaces';
import { mountSignature, movedToWindow } from '@/shell/chi-board/board-model';
import { type RunAttachState, useRunAttachedTerminal } from '@/terminal/attach-run';
import { openConversation } from '@/shell/conversations/open';
import { useTerminalStore } from '@/terminal/session-store';
import { type RailSelection, useCompanionStore } from './companion-store';
import {
	cancelRename,
	copyText,
	endSeatSession,
	endUnseatedSession,
	makeTarget,
	type Mount,
	mountOfConversation,
	mountOfTerminal,
	mountTerminalAt,
	openSeatBoard,
	openSeatForm,
	openSeatScratchpad,
	openSessionInPane,
	releaseSeat,
	renameSeat,
	seatConversation,
	selectSeat,
	selectSession,
	startRename,
	takeOverSeat,
	useSeatUi,
} from './seat-actions';
import {
	openSeatInPane,
	popOutSeat,
	popOutTerminal,
	SeatMenu,
	type SeatMenuItem,
	seatPaneBlocker,
} from './seat-menu';
import { canPopOut, POP_OUT_DESKTOP_ONLY } from '@/lib/window/window-two';
import {
	atName,
	checkSeatName,
	engineName,
	heldByOther,
	holdText,
	iykeChiRun,
	iykeSendToSeat,
	iykeSendToTerminal,
	seatSessionRef,
} from './seat-model';
import { formatSeatTime } from './seat-notice';
import type { SeatRoster, UnseatedSession } from './seat-roster';
import { sessionName } from './seat-sessions';
import { byUrgency, type SessionState, useSessionStates } from './session-state';
import { StateMark } from '@/shell/notifications/needs-you-row';

// ─── Keeping the selection true ─────────────────────────────────────────────

/**
 * The selection follows its session: one that a seat holds is shown as the
 * seat, a seat whose session changed (resumed, filled, moved) re-scopes the
 * panels, and one that is gone is let go. With nothing chosen yet, the
 * session instructions go to is the one to show. Mounted by the Companion in
 * every state.
 */
export function useRailSync(roster: SeatRoster): void {
	const target = useShellStore((s) => s.companion.activeTarget);
	const sel = useCompanionStore((s) => s.railSelection);
	const scope = useCompanionStore((s) => s.panelScopeSessionId);
	const known = useTerminalStore((s) =>
		sel?.kind === 'session' ? s.tabs.some((t) => t.id === sel.session_id) : true
	);
	const { seats, state } = roster;
	useEffect(() => {
		const { selectRail, setPanelScope } = useCompanionStore.getState();
		if (!sel) {
			if (target.kind === 'session') {
				selectRail({ kind: 'session', session_id: target.session_id }, target.session_id);
			} else if (target.kind === 'seat') {
				const seat = seats.find((s) => s.id === target.seat_id);
				if (seat) selectRail({ kind: 'seat', seat_id: seat.id }, seatSessionRef(seat));
			}
			return;
		}
		if (state !== 'ready') return;
		if (sel.kind === 'seat') {
			const seat = seats.find((s) => s.id === sel.seat_id);
			const ref = seat ? seatSessionRef(seat) : null;
			if (!seat) useCompanionStore.setState({ railSelection: null, panelScopeSessionId: null });
			else if (ref !== scope) setPanelScope(ref);
			return;
		}
		const holder = seats.find(
			(s) => s.session?.kind === 'terminal' && s.session.terminal_id === sel.session_id
		);
		if (holder) selectRail({ kind: 'seat', seat_id: holder.id }, sel.session_id);
		else if (!known && target.kind !== 'session') {
			useCompanionStore.setState({ railSelection: null, panelScopeSessionId: null });
		}
	}, [target, sel, scope, seats, state, known]);
}

// ─── Small parts ────────────────────────────────────────────────────────────

/** A row signal: one true thing, hidden when there is nothing to say. */
function Signal({
	kind,
	icon,
	title,
	moved,
	children,
}: {
	kind: 'inbox' | 'window' | 'hold';
	icon: React.ReactNode;
	title: string;
	/** D-09 `.sgl.moved`: pulse (the `ikenga-seat-moved` keyframes in styles.css). */
	moved?: boolean;
	children?: React.ReactNode;
}) {
	return (
		<span
			title={title}
			data-signal={kind}
			data-moved={moved ? 'true' : undefined}
			className="inline-flex h-[18px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-border bg-[var(--bg-raised)] px-1.5 text-xs text-foreground [&_svg]:size-3"
		>
			{icon}
			{children != null && <span>{children}</span>}
		</span>
	);
}

/** Popped out to its own window. Any other place is in the panel's Details. */
function WindowSignal({ mount, moved }: { mount: Mount; moved?: boolean }) {
	if (mount.where !== 'window') return null;
	return (
		<Signal
			kind="window"
			moved={moved}
			icon={<AppWindow aria-hidden="true" />}
			title="Popped out to a second window · the address is unchanged"
		>
			Window 2
		</Signal>
	);
}

export function useMount(terminalId: string | null): Mount {
	const root = usePaneStore((s) => s.root);
	const detached = useDetachedSurfaces((s) => s.surfaceToWindow);
	const ptyId = useTerminalStore((s) => (terminalId ? (s.tabs.find((t) => t.id === terminalId)?.ptyId ?? null) : null));
	return useMemo(
		() => (terminalId ? mountOfTerminal(terminalId, root, detached, ptyId) : { where: 'none' as const }),
		[terminalId, root, detached, ptyId]
	);
}

export function useConversationMount(sessionId: string | null): Mount {
	const root = usePaneStore((s) => s.root);
	const detached = useDetachedSurfaces((s) => s.surfaceToWindow);
	return useMemo(
		() => (sessionId ? mountOfConversation(sessionId, root, detached) : { where: 'none' as const }),
		[sessionId, root, detached]
	);
}

/** Whether a terminal id is a live PTY we can mount or pop out. */
function useTerminalLive(terminalId: string | null): boolean {
	return useTerminalStore((s) =>
		terminalId ? s.tabs.some((t) => t.id === terminalId && t.status === 'running') : false
	);
}

/** How long the rail's "moved" highlight runs: D-09's `hitpanel` 1.6 s, twice
 *  (the board's `MOVED_MS`, so both surfaces settle together). */
export const RAIL_MOVED_MS = 3_200;

/**
 * Seats whose mount has just become a second window (D-09 `popout`: after
 * *Pop out*, the row's Window 2 signal pulses and the rail's root reads
 * `seats-popout`). The first sighting is never a move: a seat already in
 * Window 2 when the rail mounts stays plain (the `roster` state). Same rule
 * as the board's `useMovedRows` (G-93, G-96).
 */
export function useMovedSeats(seats: readonly SeatView[]): ReadonlySet<string> {
	const root = usePaneStore((s) => s.root);
	const detached = useDetachedSurfaces((s) => s.surfaceToWindow);
	const tabs = useTerminalStore((s) => s.tabs);
	const prev = useRef<Map<string, string> | null>(null);
	const [moved, setMoved] = useState<ReadonlySet<string>>(() => new Set());
	useEffect(() => {
		const next = new Map<string, string>();
		const hits: string[] = [];
		for (const seat of seats) {
			const tid = seat.session?.kind === 'terminal' && seat.status !== 'vacant' ? seat.session.terminal_id : null;
			const ptyId = tid ? (tabs.find((t) => t.id === tid)?.ptyId ?? null) : null;
			const sig = mountSignature(tid ? mountOfTerminal(tid, root, detached, ptyId) : { where: 'none' });
			next.set(seat.id, sig);
			if (prev.current && movedToWindow(prev.current.get(seat.id), sig)) hits.push(seat.id);
		}
		prev.current = next;
		if (hits.length) setMoved((cur) => new Set([...cur, ...hits]));
	}, [seats, root, detached, tabs]);
	useEffect(() => {
		if (moved.size === 0) return;
		const t = setTimeout(() => setMoved(new Set()), RAIL_MOVED_MS);
		return () => clearTimeout(t);
	}, [moved]);
	return moved;
}

export function IykeLine({ cmd }: { cmd: string }) {
	return (
		<div
			className="flex h-8 shrink-0 items-center gap-2 border-t px-4 font-mono text-xs"
			style={{ borderColor: 'var(--border-soft)', color: 'var(--fg-muted)' }}
		>
			<b className="font-semibold" style={{ color: 'var(--fg)' }}>
				iyke
			</b>
			<span data-iyke-line="" className="min-w-0 flex-1 truncate" style={{ color: 'var(--fg)' }} title={`iyke ${cmd}`}>
				{cmd}
			</span>
			<button
				type="button"
				onClick={() => copyText(`iyke ${cmd}`, `Copied iyke ${cmd}`)}
				aria-label="Copy the iyke command"
				className="inline-flex shrink-0 items-center gap-1 rounded-sm px-1 hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
			>
				<Copy className="h-3 w-3" aria-hidden="true" />
				Copy
			</button>
		</div>
	);
}

/** The iyke call ↵ would make right now, with the draft in it (Principle 5). */
export function iykeForTarget(target: CompanionTarget, seats: readonly SeatView[], draft: string, defaultEngine: string | null): string {
	switch (target.kind) {
		case 'seat': {
			const seat = seats.find((s) => s.id === target.seat_id);
			return iykeSendToSeat(seat?.name ?? '<seat>', draft);
		}
		case 'session':
			return iykeSendToTerminal(target.session_id, draft);
		case 'new':
			return iykeChiRun(target.engine_id ?? defaultEngine ?? '<engine>', false, draft);
		case 'persistent':
			return iykeChiRun(target.engine_id ?? defaultEngine ?? '<engine>', true, draft);
	}
}

// ─── Rows ───────────────────────────────────────────────────────────────────

export type MenuState =
	| { kind: 'seat'; seatId: string; x: number; y: number }
	| { kind: 'session'; id: string; x: number; y: number };

// Focus is an outline (2px --primary, offset -2px), not a ring: the selected
// row has its own edge and background, and focus has to show on top of both.
const ROW_CLASS =
	'group/row relative flex min-w-0 items-start gap-2.5 rounded-[var(--radius-md)] px-2 py-2 outline-none hover:bg-[var(--bg-raised)] aria-selected:bg-[var(--bg-raised)] focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary';

const MARK = { needs: 'waiting', working: 'working', quiet: 'done' } as const;
const WORD_COLOR = {
	needs: 'text-[var(--achievement-text)]',
	working: 'text-[var(--live-text)]',
	quiet: 'text-muted-foreground',
} as const;

/** What both kinds of row draw: mark, name and signals, one status word, task. */
function RowBody({
	state,
	name,
	signals,
	engine,
	menuLabel,
	onMenu,
}: {
	state: SessionState;
	name: React.ReactNode;
	signals?: React.ReactNode;
	engine: string;
	menuLabel: string;
	onMenu: (x: number, y: number) => void;
}) {
	const failed = state.failure !== null && state.requests.length === 0;
	const task = state.task ?? engine;
	return (
		<>
			<span className="flex h-5 items-center">
				<StateMark kind={failed ? 'failed' : MARK[state.group]} />
			</span>
			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				<span className="flex h-5 min-w-0 items-center gap-1.5">
					{name}
					<span
						data-status-word=""
						title={
							state.doing.kind === 'open' ? 'This engine doesn’t say what it is doing' : undefined
						}
						className={cn(
							'ml-auto shrink-0 text-xs',
							failed ? 'text-[var(--danger-text)]' : WORD_COLOR[state.group]
						)}
					>
						{state.word}
					</span>
				</span>
				<span className="flex min-w-0 items-center gap-1">
					<span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground" title={task}>
						{task}
					</span>
					{signals}
					<button
						type="button"
						tabIndex={-1}
						aria-haspopup="menu"
						aria-label={menuLabel}
						title={`${menuLabel} (Shift+F10)`}
						onClick={(e) => {
							const r = e.currentTarget.getBoundingClientRect();
							onMenu(r.left, r.bottom + 4);
						}}
						className="-my-1 grid size-6 shrink-0 place-items-center rounded-sm text-muted-foreground opacity-0 hover:bg-[var(--bg-sunken)] hover:text-foreground group-hover/row:opacity-100 group-focus-within/row:opacity-100 group-aria-selected/row:opacity-100"
					>
						<MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
					</button>
				</span>
			</span>
		</>
	);
}

/** F2 / *Rename…* inline: live §1.2 validation; ↵ renames, Esc or a click
 *  elsewhere cancels. `onMessage` reports the line shown under the row. */
function RenameField({
	seat,
	taken,
	removing,
	onMessage,
}: {
	seat: SeatView;
	taken: string[];
	removing: string[];
	onMessage: (message: string) => void;
}) {
	const [value, setValue] = useState(seat.name);
	const [hostError, setHostError] = useState<string | null>(null);
	const ref = useRef<HTMLInputElement | null>(null);
	const check = checkSeatName(value, taken, { except: seat.name, removing });
	useEffect(() => {
		ref.current?.focus();
		ref.current?.select();
	}, []);
	const shown = hostError ?? (check.ok || check.empty ? '' : check.message);
	useEffect(() => onMessage(shown), [shown, onMessage]);
	return (
		<input
			ref={ref}
			type="text"
			value={value}
			data-seat-name-field=""
			aria-label={`New name for @${seat.name}`}
			aria-invalid={Boolean(shown) || undefined}
			spellCheck={false}
			autoComplete="off"
			onChange={(e) => {
				setValue(e.target.value);
				setHostError(null);
			}}
			onKeyDown={(e) => {
				e.stopPropagation();
				if (e.key === 'Escape') {
					e.preventDefault();
					cancelRename();
				} else if (e.key === 'Enter') {
					e.preventDefault();
					const next = value.trim();
					if (next === seat.name) return cancelRename();
					if (!check.ok) return;
					void renameSeat(seat, next).then((err) => {
						if (err) setHostError(err);
					});
				}
			}}
			onBlur={() => {
				// A click elsewhere cancels, like Esc (the name only changes on ↵).
				setTimeout(() => {
					if (useSeatUi.getState().renaming === seat.id && document.activeElement !== ref.current) cancelRename();
				}, 0);
			}}
			className="h-[22px] min-w-0 flex-1 rounded-[var(--radius-xs)] border bg-[var(--bg-sunken)] px-1 font-mono text-[13px] text-[var(--fg)] outline-none"
			style={{ borderColor: shown ? 'var(--danger)' : 'var(--primary)' }}
		/>
	);
}

function SeatRow({
	seat,
	state,
	selected,
	focusable,
	renaming,
	takenNames,
	removingNames,
	moved,
	onOpen,
	onMenu,
}: {
	seat: SeatView;
	state: SessionState;
	selected: boolean;
	focusable: boolean;
	renaming: boolean;
	takenNames: string[];
	removingNames: string[];
	/** Just popped out to Window 2 (D-09 `popout`): its Window 2 signal pulses. */
	moved: boolean;
	onOpen: () => void;
	onMenu: (x: number, y: number) => void;
}) {
	const terminalId = seat.session?.kind === 'terminal' ? seat.session.terminal_id : null;
	const conversation = seatConversation(seat);
	const terminalMount = useMount(seat.status === 'vacant' ? null : terminalId);
	const conversationMount = useConversationMount(conversation?.id ?? null);
	const mount = conversation ? conversationMount : terminalMount;
	const live = useTerminalLive(terminalId);
	const held = holdText(seat.hold, formatSeatTime);
	const canMount = seat.status !== 'vacant' && live && terminalId !== null;
	const [renameMsg, setRenameMsg] = useState('');

	if (renaming) {
		return (
			<div role="option" aria-selected={selected} tabIndex={-1} data-seat={seat.id} className={ROW_CLASS}>
				<span className="flex h-5 items-center">
					<StateMark kind={MARK[state.group]} />
				</span>
				<div className="min-w-0 flex-1">
					<RenameField seat={seat} taken={takenNames} removing={removingNames} onMessage={setRenameMsg} />
					<div role="status" data-rename-error="" className="pt-1 text-xs text-[var(--danger-text)]">
						{renameMsg}
					</div>
				</div>
			</div>
		);
	}
	return (
		<div
			role="option"
			aria-selected={selected}
			tabIndex={focusable ? 0 : -1}
			id={`seat-row-${seat.id}`}
			data-seat={seat.id}
			data-status={seat.status}
			data-group={state.group}
			aria-label={[atName(seat.name), state.spoken, state.task, held].filter(Boolean).join(', ')}
			onClick={(e) => {
				if (!(e.target as HTMLElement).closest('button')) onOpen();
			}}
			onContextMenu={(e) => {
				e.preventDefault();
				onMenu(e.clientX, e.clientY);
			}}
			onPointerDown={
				canMount && terminalId
					? (e) => {
							if ((e.target as HTMLElement).closest('button')) return;
							beginPointerDrag(e, {
								label: atName(seat.name),
								onStart: () =>
									useDragState
										.getState()
										.startExternal((paneId, mode) => mountTerminalAt(terminalId, paneId, mode, seat.name)),
								onEnd: () => useDragState.getState().end(),
							});
						}
					: undefined
			}
			className={ROW_CLASS}
		>
			<RowBody
				state={state}
				engine={engineName(seat.engine_id)}
				name={
					<span className="min-w-0 truncate font-mono text-[13px] font-medium text-foreground">
						@{seat.name}
					</span>
				}
				signals={
					<>
						{held && <Signal kind="hold" icon={<Lock aria-hidden="true" />} title={held} />}
						{seat.inbox_count > 0 && seat.status !== 'vacant' && (
							<Signal kind="inbox" icon={<Inbox aria-hidden="true" />} title={`inbox: ${seat.inbox_count}`}>
								{seat.inbox_count}
							</Signal>
						)}
						<WindowSignal mount={mount} moved={moved} />
					</>
				}
				menuLabel={`Seat actions for @${seat.name}`}
				onMenu={onMenu}
			/>
		</div>
	);
}

function UnseatedRow({
	session,
	state,
	selected,
	focusable,
	onOpen,
	onMenu,
}: {
	session: UnseatedSession;
	state: SessionState;
	selected: boolean;
	focusable: boolean;
	onOpen: () => void;
	onMenu: (x: number, y: number) => void;
}) {
	const mount = useMount(session.id);
	const name = sessionName(session.id);
	return (
		<div
			role="option"
			aria-selected={selected}
			tabIndex={focusable ? 0 : -1}
			data-session={session.id}
			data-group={state.group}
			aria-label={[name, 'no seat', state.spoken, state.task].filter(Boolean).join(', ')}
			onClick={(e) => {
				if (!(e.target as HTMLElement).closest('button')) onOpen();
			}}
			onContextMenu={(e) => {
				e.preventDefault();
				onMenu(e.clientX, e.clientY);
			}}
			onPointerDown={(e) => {
				if ((e.target as HTMLElement).closest('button')) return;
				const parked = session.parkedIdx;
				beginPointerDrag(e, {
					label: name,
					onStart: () =>
						parked !== null
							? useDragState.getState().startDock(parked)
							: useDragState
									.getState()
									.startExternal((paneId, mode) => mountTerminalAt(session.id, paneId, mode, null)),
					onEnd: () => useDragState.getState().end(),
				});
			}}
			className={ROW_CLASS}
		>
			<RowBody
				state={state}
				engine={engineName(session.engineId)}
				name={<span className="min-w-0 truncate text-[13px] font-medium text-foreground">{name}</span>}
				signals={<WindowSignal mount={mount} />}
				menuLabel={`Session actions for ${name}`}
				onMenu={onMenu}
			/>
		</div>
	);
}

// ─── Menus ──────────────────────────────────────────────────────────────────

export function seatMenuItems(
	seat: SeatView,
	isTarget: boolean,
	mount: Mount,
	live: boolean,
	run: RunAttachState | undefined
): SeatMenuItem[] {
	const vacant = seat.status === 'vacant';
	const conversation = Boolean(seatConversation(seat));
	const inWindow = mount.where === 'window';
	// WP-69 (§4.4): a persistent-run seat opens / pops out a terminal attached
	// to its tmux session; a one-off run stays "headless run — nothing to show".
	const noPane = seatPaneBlocker(seat, live, run);
	const items: SeatMenuItem[] = [];
	// §5.5: only while another client holds the seat.
	if (heldByOther(seat.hold, UI_SEAT_CLIENT)) {
		items.push(
			{
				label: 'Take over',
				sub: holdText(seat.hold, formatSeatTime) ?? undefined,
				title: 'Take this seat from the client holding it (it is told on its next call)',
				run: () => void takeOverSeat(seat),
			},
			{ sep: true }
		);
	}
	items.push(
		{
			label: inWindow ? 'Open in pane — back to main window' : 'Open in pane',
			disabled: Boolean(noPane),
			title: noPane,
			run: () => openSeatInPane(seat, run),
		},
		{
			label: 'Make dispatch target',
			disabled: isTarget,
			title: isTarget ? 'Already the dispatch target' : '',
			run: () => makeTarget({ kind: 'seat', seat_id: seat.id }, seatSessionRef(seat)),
		},
		{ label: 'Open scratchpad', sub: seat.address, run: () => openSeatScratchpad(seat) },
		{
			label: 'Pop out',
			sub: inWindow ? 'in Window 2' : 'to Window 2',
			disabled: !canPopOut() || Boolean(noPane) || inWindow,
			title: !canPopOut() ? POP_OUT_DESKTOP_ONLY : inWindow ? 'Already in Window 2' : noPane,
			run: () => popOutSeat(seat, run),
		},
		{ label: 'All seats', sub: 'seat board', run: openSeatBoard },
		{ sep: true },
		{
			label: 'Rename…',
			sub: 'F2',
			run: () => {
				selectSeat(seat);
				startRename(seat.id);
			},
		},
		{ label: 'Copy address', sub: atName(seat.name), run: () => copyText(atName(seat.name), `Copied ${atName(seat.name)}`) },
		{
			label: 'Copy as iyke',
			run: () => {
				const cmd = iykeSendToSeat(seat.name, '');
				copyText(`iyke ${cmd}`, `Copied iyke ${cmd}`);
			},
		},
		{ sep: true }
	);
	if (seat.hold && seat.hold.client === UI_SEAT_CLIENT && seat.hold.expires_at > Date.now()) {
		items.push({ label: 'Release hold', sub: holdText(seat.hold, formatSeatTime) ?? undefined, run: () => void releaseSeat(seat) });
	}
	items.push(
		{
			label: 'End session',
			personOnly: true,
			sub: 'the seat stays',
			disabled: vacant || conversation,
			title: vacant
				? 'No session in this seat'
				: conversation
					? 'A conversation doesn’t end. Stop its turn, or delete it, from the conversation'
					: '',
			run: () => void endSeatSession(seat),
		},
		{
			label: 'Remove seat…',
			sub: 'Del',
			danger: true,
			run: () => useSeatUi.setState({ confirmRemove: seat.id }),
		}
	);
	return items;
}

export function sessionMenuItems(session: UnseatedSession, isTarget: boolean, mount: Mount): SeatMenuItem[] {
	const name = sessionName(session.id);
	const live = session.status === 'running';
	const inWindow = mount.where === 'window';
	const items: SeatMenuItem[] = [
		{
			label: 'Seat this session…',
			disabled: !session.engineId || !live,
			title: !session.engineId ? 'A plain shell has no engine to seat' : !live ? 'Only a running session can be seated' : '',
			run: () => openSeatForm({ seatSession: session.id }),
		},
		{ sep: true },
		{
			label: inWindow ? 'Open in pane — back to main window' : 'Open in pane',
			run: () => openSessionInPane(session.id),
		},
		{
			label: 'Make dispatch target',
			disabled: isTarget,
			title: isTarget ? 'Already the dispatch target' : '',
			run: () => makeTarget({ kind: 'session', session_id: session.id }, session.id),
		},
		{
			label: 'Pop out',
			sub: 'to Window 2',
			disabled: !canPopOut() || inWindow || !live,
			title: !canPopOut()
				? POP_OUT_DESKTOP_ONLY
				: inWindow
					? 'Already in Window 2'
					: !live
						? 'Its terminal isn’t running'
						: '',
			run: () => popOutTerminal(session.id, name),
		},
		{
			label: 'Copy as iyke',
			run: () => {
				const cmd = iykeSendToTerminal(session.id, '');
				copyText(`iyke ${cmd}`, `Copied iyke ${cmd}`);
			},
		},
	];
	// The session tab's own actions (spec §3.11 #66) stay reachable for a
	// terminal parked in the Companion by a pane drop (D-09 rule 7).
	if (session.parkedIdx !== null) {
		const idx = session.parkedIdx;
		items.push(
			{ sep: true },
			{
				label: 'Move to pane',
				run: () => {
					const view = useCompanionStore.getState().tabs[idx];
					const panes = usePaneStore.getState();
					if (view && panes.placeView(panes.focusedId, { ...view, pinned: undefined }, 'append')) {
						useCompanionStore.getState().closeTab(idx);
					}
				},
			},
			{ label: 'Remove from Companion', run: () => useCompanionStore.getState().closeTab(idx) }
		);
	}
	items.push({ sep: true }, { label: 'End session', personOnly: true, disabled: !live, run: () => void endUnseatedSession(session.id) });
	return items;
}

export function SeatMenuHost({
	menu,
	roster,
	target,
	onClose,
}: {
	menu: MenuState;
	roster: SeatRoster;
	target: CompanionTarget;
	onClose: (restoreFocus: boolean) => void;
}) {
	const seat = menu.kind === 'seat' ? roster.seats.find((s) => s.id === menu.seatId) : undefined;
	const session = menu.kind === 'session' ? roster.unseated.find((u) => u.id === menu.id) : undefined;
	// WP-69: a persistent-run seat's mount is its tmux-attached terminal's
	// (§4.4); subscribing here also re-renders the menu once the run's tmux
	// session is known (`seatPaneBlocker` takes `runAttach.state`).
	const runAttach = useRunAttachedTerminal(
		seat?.session?.kind === 'run' ? { runId: seat.session.run_id, engineId: seat.engine_id } : null
	);
	const terminalId =
		seat?.session?.kind === 'terminal'
			? seat.session.terminal_id
			: (runAttach.terminalId ?? session?.id ?? null);
	const conversation = seat ? seatConversation(seat) : undefined;
	const terminalMount = useMount(terminalId);
	const conversationMount = useConversationMount(conversation?.id ?? null);
	const mount = conversation ? conversationMount : terminalMount;
	const live = useTerminalLive(terminalId);
	if (seat) {
		const isTarget = target.kind === 'seat' && target.seat_id === seat.id;
		return (
			<SeatMenu
				label={`Seat actions for @${seat.name}`}
				x={menu.x}
				y={menu.y}
				items={seatMenuItems(seat, isTarget, mount, live, runAttach.state)}
				onClose={onClose}
			/>
		);
	}
	if (session) {
		const isTarget = target.kind === 'session' && target.session_id === session.id;
		return (
			<SeatMenu
				label={`Session actions for ${sessionName(session.id)}`}
				x={menu.x}
				y={menu.y}
				items={sessionMenuItems(session, isTarget, mount)}
				onClose={onClose}
			/>
		);
	}
	return null;
}

// ─── The rail ───────────────────────────────────────────────────────────────

/** Where the selection goes when a selected seat is removed (D-09 `removeSeat`). */
export function nextAfterRemove(
	seat: SeatView,
	roster: Pick<SeatRoster, 'seats' | 'unseated'>
): { sel: RailSelection; scope: string | null } | null {
	if (seat.session?.kind === 'terminal' && seat.status !== 'vacant') {
		return { sel: { kind: 'session', session_id: seat.session.terminal_id }, scope: seat.session.terminal_id };
	}
	const other = roster.seats.find((s) => s.id !== seat.id);
	if (other) return { sel: { kind: 'seat', seat_id: other.id }, scope: seatSessionRef(other) };
	const u = roster.unseated[0];
	if (u) return { sel: { kind: 'session', session_id: u.id }, scope: u.id };
	return null;
}

type ListRow =
	| { key: string; seat: SeatView; session?: undefined }
	| { key: string; seat?: undefined; session: UnseatedSession };

/** Show a row's session in the Companion without opening anything. */
function show(row: ListRow): void {
	if (row.seat) selectSeat(row.seat);
	else selectSession(row.session.id);
}

/** Show it, and bring its terminal up. A popped-out one stays where it is:
 *  picking a row must not close the window it was moved to. */
function open(row: ListRow): void {
	show(row);
	useCompanionStore.getState().setState('expanded');
	const { root } = usePaneStore.getState();
	const { surfaceToWindow } = useDetachedSurfaces.getState();
	const conversation = row.seat && seatConversation(row.seat);
	if (conversation) {
		const at = mountOfConversation(conversation.id, root, surfaceToWindow);
		if (at.where !== 'window') openConversation(conversation.id);
		return;
	}
	const id = row.seat
		? row.seat.session?.kind === 'terminal' && row.seat.status !== 'vacant'
			? row.seat.session.terminal_id
			: null
		: row.session.id;
	const tab = useTerminalStore.getState().tabs.find((t) => t.id === id);
	if (!id || !tab) return;
	const mount = mountOfTerminal(id, root, surfaceToWindow, tab.ptyId);
	if (mount.where !== 'window') openSessionInPane(id);
}

const GROUP_TITLE = { needs: 'Needs you', working: 'Working', quiet: 'Quiet' } as const;
const FOOT =
	'inline-flex h-8 items-center gap-1.5 rounded-[var(--radius-sm)] border px-3 text-[13px] font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring';

export function SeatRail({ roster }: { roster: SeatRoster }) {
	const { seats, unseated, state, error, removingNames } = roster;
	const states = useSessionStates(roster);
	const sel = useCompanionStore((s) => s.railSelection);
	const target = useShellStore((s) => s.companion.activeTarget);
	const renaming = useSeatUi((s) => s.renaming);
	const [menu, setMenu] = useState<MenuState | null>(null);
	const listRef = useRef<HTMLDivElement | null>(null);
	const returnFocusRef = useRef<string | null>(null);

	const groups = useMemo(
		() =>
			byUrgency<ListRow>(
				[
					...seats.map((seat) => ({ key: `seat:${seat.id}`, seat })),
					...unseated.map((session) => ({ key: `session:${session.id}`, session })),
				],
				states.of
			),
		[seats, unseated, states]
	);
	const rows = useMemo(() => groups.flatMap((g) => g.rows), [groups]);
	const selectedKey = sel ? (sel.kind === 'seat' ? `seat:${sel.seat_id}` : `session:${sel.session_id}`) : null;
	const tabStop = rows.some((r) => r.key === selectedKey) ? selectedKey : (rows[0]?.key ?? null);
	const takenNames = seats.map((s) => s.name);
	const empty = state === 'ready' && seats.length === 0;
	const moved = useMovedSeats(seats);

	const focusKey = useCallback((key: string) => {
		listRef.current
			?.querySelector<HTMLElement>(
				key.startsWith('seat:') ? `[data-seat="${key.slice(5)}"]` : `[data-session="${key.slice(8)}"]`
			)
			?.focus();
	}, []);

	const openMenuFor = (row: ListRow, x: number, y: number) => {
		returnFocusRef.current = row.key;
		setMenu(row.seat ? { kind: 'seat', seatId: row.seat.id, x, y } : { kind: 'session', id: row.session.id, x, y });
	};

	const closeMenu = useCallback(
		(restore: boolean) => {
			setMenu(null);
			const key = returnFocusRef.current;
			returnFocusRef.current = null;
			// Checked when the timer fires: *Rename…* opens its field after the
			// menu closes, and the field must keep the focus.
			if (restore && key) {
				setTimeout(() => {
					if (!useSeatUi.getState().renaming) focusKey(key);
				}, 0);
			}
		},
		[focusKey]
	);

	function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
		const el = (e.target as HTMLElement).closest<HTMLElement>('[role="option"]');
		const tag = (e.target as HTMLElement).tagName;
		// A row's own button and the rename field handle their own keys.
		if (!el || tag === 'INPUT' || tag === 'BUTTON' || e.altKey) return;
		const key = el.dataset.seat ? `seat:${el.dataset.seat}` : `session:${el.dataset.session}`;
		const i = rows.findIndex((r) => r.key === key);
		const row = rows[i];
		if (!row) return;
		const last = rows.length - 1;
		const to = {
			ArrowDown: Math.min(last, i + 1),
			ArrowUp: Math.max(0, i - 1),
			Home: 0,
			End: last,
			' ': i,
		}[e.key];
		if (to !== undefined) {
			e.preventDefault();
			show(rows[to]!);
			// Focus follows once the row re-renders as selected.
			setTimeout(() => focusKey(rows[to]!.key), 0);
		} else if (e.key === 'Enter') {
			e.preventDefault();
			open(row);
		} else if (e.key === 'F2' && row.seat) {
			e.preventDefault();
			selectSeat(row.seat);
			startRename(row.seat.id);
		} else if (e.key === 'Delete' && row.seat) {
			e.preventDefault();
			useSeatUi.setState({ confirmRemove: row.seat.id });
		} else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
			e.preventDefault();
			const r = el.getBoundingClientRect();
			openMenuFor(row, r.left + 24, r.top + 28);
		}
	}

	// The empty state's *Seat this session…*: the selected session, else the first seatable one.
	const seatable = unseated.filter((u) => u.engineId && u.status === 'running');
	const emptySeatTarget =
		(sel?.kind === 'session' ? seatable.find((u) => u.id === sel.session_id) : undefined) ?? seatable[0];

	return (
		<div
			data-state={empty ? 'seats-empty' : moved.size > 0 ? 'seats-popout' : 'seats-roster'}
			className="flex min-h-0 flex-1 flex-col"
		>
			<div className="min-h-0 flex-1 overflow-y-auto px-2 py-3">
				{state === 'loading' && (
					<p role="status" className="px-2 pb-3 text-[13px] text-muted-foreground">
						Reading seats…
					</p>
				)}
				{state === 'error' && (
					<div role="alert" className="px-2 pb-3 text-[13px]">
						<p className="text-foreground">Couldn’t read this project’s seats.</p>
						{error && <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{error}</p>}
						<button
							type="button"
							onClick={() => void invalidateSeats(roster.projectId)}
							className="mt-1 rounded-[var(--radius-xs)] text-xs text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
						>
							Try again
						</button>
					</div>
				)}
				{states.needs.state === 'failed' && (
					<p role="alert" className="px-2 pb-3 text-[13px] text-foreground">
						Couldn’t check what needs you, so a waiting session may not be marked.
					</p>
				)}
				{empty && (
					<div className="px-2 pb-4">
						<p className="text-[13px] leading-normal text-foreground">
							A seat keeps an agent’s name when its pane moves or its session ends.
						</p>
						<button
							type="button"
							disabled={!emptySeatTarget}
							title={emptySeatTarget ? `Seat ${sessionName(emptySeatTarget.id)}` : 'No open sessions to seat'}
							onClick={() => emptySeatTarget && openSeatForm({ seatSession: emptySeatTarget.id })}
							className={cn(FOOT, 'mt-3 border-border hover:bg-[var(--bg-raised)] disabled:cursor-not-allowed disabled:text-muted-foreground')}
						>
							Seat this session…
						</button>
					</div>
				)}

				<div ref={listRef} role="listbox" aria-label="Seats and unseated sessions" onKeyDown={onKeyDown}>
					{groups.map(
						({ group, rows: inGroup }) =>
							inGroup.length > 0 && (
								// biome-ignore lint/a11y/useSemanticElements: an ARIA listbox group, not a form fieldset
								<div
									key={group}
									role="group"
									aria-labelledby={`chi-group-${group}`}
									data-session-group={group}
									className="border-border-soft pb-3 [&+&]:border-t [&+&]:pt-3"
								>
									<div id={`chi-group-${group}`} className="flex items-baseline gap-2 px-2 pb-1 text-[13px]">
										<span className="font-semibold text-foreground">{GROUP_TITLE[group]}</span>
										<span className="text-xs text-muted-foreground">{inGroup.length}</span>
									</div>
									{inGroup.map((row) => {
										const common = {
											state: states.of(row.key),
											selected: row.key === selectedKey,
											focusable: row.key === tabStop,
											onOpen: () => open(row),
											onMenu: (x: number, y: number) => openMenuFor(row, x, y),
										};
										return row.seat ? (
											<SeatRow
												key={row.key}
												{...common}
												seat={row.seat}
												renaming={renaming === row.seat.id}
												takenNames={takenNames}
												removingNames={removingNames}
												moved={moved.has(row.seat.id)}
											/>
										) : (
											<UnseatedRow key={row.key} {...common} session={row.session} />
										);
									})}
								</div>
							)
					)}
				</div>
				{states.elsewhere > 0 && (
					<button
						type="button"
						onClick={() => void runCommand({ command: 'needs-you.open', source: 'palette' })}
						className="w-full rounded-[var(--radius-sm)] px-2 py-1.5 text-left text-xs text-muted-foreground outline-none hover:bg-[var(--bg-raised)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
					>
						{states.elsewhere} more need{states.elsewhere === 1 ? 's' : ''} you outside this list
					</button>
				)}
			</div>

			<div className="flex shrink-0 flex-wrap items-center gap-1 p-3">
				<button
					type="button"
					data-new-seat=""
					onClick={() => openSeatForm()}
					className={cn(FOOT, 'border-[var(--edge)] bg-[var(--bg-raised)] hover:bg-[var(--bg-sunken)]')}
				>
					<Plus className="h-4 w-4" aria-hidden="true" />
					New seat
				</button>
				<button
					type="button"
					onClick={openSeatBoard}
					title="All seats — open the seat board"
					className={cn(FOOT, 'border-transparent text-muted-foreground hover:bg-[var(--bg-raised)] hover:text-foreground')}
				>
					<LayoutGrid className="h-4 w-4" aria-hidden="true" />
					All seats
				</button>
			</div>

			{menu && <SeatMenuHost menu={menu} roster={roster} target={target} onClose={closeMenu} />}
		</div>
	);
}
