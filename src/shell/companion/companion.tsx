// The Chi Companion — the right-hand region of the frame. It shows one
// session, the selected one (`session-panel.tsx`), above the one instruction
// box (`dispatch-bar.tsx`). The list of sessions is the Chi sidebar's
// (`seat-rail.tsx`); all of them read the same `session-state.ts`.
//
// It renders STATE, never model prose (ADR-021 / spec §5.4): whatever an
// agent says lives in its terminal, never here. `companion.conformance.test.ts`
// enforces that for everything under this directory.
//
// `data-state` map (G-55): `seats-create` (the New-seat form), `seats-vacant`
// (a vacant seat's panel), `seats-dispatch` (the target picker open),
// `seats-rest` (the 36 px strip). `seats-roster` / `-empty` / `-popout` are
// the sidebar's.

import { ChevronRight } from 'lucide-react';
import { type ComponentProps, useEffect, useRef, useState } from 'react';
import { cn } from '@/components/ui/utils';
import { labelFor } from '@/lib/keymap/registry';
import { useDragState } from '@/lib/panes/drag-state';
import { usePaneStore } from '@/lib/panes/pane-store';
import { useDropTarget } from '@/lib/panes/pointer-drag';
import type { LeafNode, PaneNode, PaneView } from '@/lib/panes/types';
import { useShellStore } from '@/lib/shell/shell-store';
import { listen } from '@/lib/transport';
import { COMPANION_FOCUS_EVENT } from '@/shell/companion-focus';
import { CollapsedStrip } from './collapsed-strip';
import {
	COMPANION_MAX_WIDTH,
	COMPANION_MIN_WIDTH,
	focusCompanion,
	useCompanionStore,
} from './companion-store';
import { onCycleKey } from './cycle-target';
import { DispatchBar } from './dispatch-bar';
import { focusRequest, selectSeat, selectSession, useSeatUi } from './seat-actions';
import { SeatForm } from './seat-form';
import { seatSessionRef } from './seat-model';
import { SeatNoticeHost } from './seat-notice-host';
import { type MenuState, SeatMenuHost, useRailSync } from './seat-rail';
import { SeatRemoveDialog } from './seat-remove-dialog';
import { type SeatRoster, useSeatRoster } from './seat-roster';
import { ICON, SessionPanel, SubjectHeader, useSubject } from './session-panel';
import { useSessionStates } from './session-state';

/** Window event WP-03's ⌘2 (rail → Chi) dispatches — owned by the rail's
 *  dependency-free seam module; re-exported here for tests and callers. */
export { COMPANION_FOCUS_EVENT };
/** Window event the scoped panels' empty action dispatches. */
export const COMPANION_PICK_SESSION_EVENT = 'ikenga:companion-pick-session';

type HookPayload = {
	request_id?: string;
	ikenga_terminal_id?: string;
	hook_event_name?: string;
	tool_name?: string;
	tool_input?: Record<string, unknown>;
	prompt?: string;
	held?: boolean;
};

/** Feeds the §5.6 permission queue from the hooks bus. Mounted once, by the
 *  Companion, whatever its state — the strip badge needs the count too. */
function usePermissionFeed() {
	useEffect(() => {
		const offs: Array<() => void> = [];
		let alive = true;
		const keep = (p: Promise<() => void>) =>
			p.then((off) => (alive ? offs.push(off) : off())).catch(() => {});
		keep(
			listen<HookPayload>('hooks://event', (event) => {
				const p = event.payload;
				if (!p?.request_id) return;
				const isPermission = p.hook_event_name === 'PermissionRequest';
				const isHeldTool = p.hook_event_name === 'PreToolUse' && p.held;
				if (!isPermission && !isHeldTool) return;
				useCompanionStore.getState().receivePermission({
					id: p.request_id,
					kind: isPermission ? 'permission' : 'tool_use',
					toolName: p.tool_name || (isPermission ? 'Action' : 'Tool use'),
					toolInput: p.tool_input,
					prompt: p.prompt,
					sessionId: p.ikenga_terminal_id,
				});
			})
		);
		keep(
			listen<{ requestId?: string; decision?: string }>('hooks://decision', (event) => {
				const d = event.payload;
				if (!d?.requestId) return;
				useCompanionStore.getState().permissionDecided(d.requestId, d.decision ?? 'denied');
			})
		);
		return () => {
			alive = false;
			for (const off of offs) off();
		};
	}, []);
}

/** ⌘2 (`ikenga:companion-focus`) and the panels' "Choose a session" action. */
function useCompanionWindowEvents() {
	useEffect(() => {
		const onFocus = () => focusCompanion();
		const onPick = () => useCompanionStore.getState().openTargetPicker();
		window.addEventListener(COMPANION_FOCUS_EVENT, onFocus);
		window.addEventListener(COMPANION_PICK_SESSION_EVENT, onPick);
		return () => {
			window.removeEventListener(COMPANION_FOCUS_EVENT, onFocus);
			window.removeEventListener(COMPANION_PICK_SESSION_EVENT, onPick);
		};
	}, []);
}

function findLeaf(node: PaneNode, id: string): LeafNode | null {
	if (node.type === 'leaf') return node.id === id ? node : null;
	for (const child of node.children) {
		const found = findLeaf(child, id);
		if (found) return found;
	}
	return null;
}

/** The pane tab a pane-source drag is carrying, if any. */
function draggedPaneView(): PaneView | null {
	const d = useDragState.getState();
	if (!d.active || d.source !== 'pane' || d.srcLeafId == null || d.srcTabIdx == null) return null;
	return findLeaf(usePaneStore.getState().root, d.srcLeafId)?.tabs[d.srcTabIdx] ?? null;
}

export function Companion() {
	const companionState = useCompanionStore((s) => s.state);
	const setState = useCompanionStore((s) => s.setState);
	const appendView = useCompanionStore((s) => s.appendView);
	const width = useCompanionStore((s) => s.width);
	const setWidth = useCompanionStore((s) => s.setWidth);
	const sel = useCompanionStore((s) => s.railSelection);
	const form = useSeatUi((s) => s.form);
	const roster = useSeatRoster();
	const pending =
		Object.values(roster.pendingBySession).reduce((n, x) => n + x, 0) + roster.pendingUnattributed;
	const live =
		roster.seats.some((s) => s.status === 'live' || s.status === 'run') ||
		roster.unseated.some((u) => u.status === 'running');
	const [dropHover, setDropHover] = useState(false);

	usePermissionFeed();
	useCompanionWindowEvents();
	useRailSync(roster);

	// Pane → Companion. A session is a reference, not a move: the terminal
	// stays in its pane (output lives there, ADR-021) and the Companion gains
	// it as a rail row (unseated, or its seat). Only terminal tabs are sessions.
	const drop = useDropTarget({
		accepts: () => draggedPaneView()?.kind === 'terminal',
		onOver: () => setDropHover(true),
		onLeave: () => setDropHover(false),
		onDrop: () => {
			setDropHover(false);
			const view = draggedPaneView();
			if (view?.kind === 'terminal') appendView({ kind: 'terminal', sessionId: view.sessionId });
			useDragState.getState().end();
		},
	});

	if (companionState === 'hidden') return <SeatNoticeHost />;

	const selectedKey = sel
		? sel.kind === 'seat'
			? `seat:${sel.seat_id}`
			: `session:${sel.session_id}`
		: null;

	if (companionState === 'collapsed') {
		return (
			<>
				<Strip
					pendingPermissions={pending}
					live={live}
					onExpand={() => useCompanionStore.getState().focusDispatch()}
					roster={roster}
					selectedKey={selectedKey}
					onPickSeat={(seat, toPermission) => {
						setState('expanded');
						selectSeat(seat);
						if (toPermission) focusRequest(seatSessionRef(seat));
					}}
					onPickSession={(id, toPermission) => {
						setState('expanded');
						selectSession(id);
						if (toPermission) focusRequest(id);
					}}
					dropProps={drop}
					dropHover={dropHover}
				/>
				<SeatNoticeHost />
				<SeatRemoveDialog roster={roster} />
			</>
		);
	}

	return (
		<aside
			aria-label="Chi companion"
			className={cn(
				'relative flex h-full shrink-0 flex-col border-l',
				dropHover && 'ring-2 ring-inset ring-[var(--primary)]'
			)}
			style={{
				width: `${width}px`,
				background: 'var(--bg-surface)',
				borderColor: 'var(--border-soft)',
			}}
			onKeyDown={(e) => onCycleKey(e, roster)}
			{...drop}
		>
			<CompanionResizeHandle width={width} setWidth={setWidth} />
			{form ? (
				<SeatForm key={form.seatSession ?? 'new'} roster={roster} init={form} />
			) : (
				<Shown roster={roster} onCollapse={() => setState('collapsed')} />
			)}
			<DispatchBar roster={roster} />
			<SeatNoticeHost />
			<SeatRemoveDialog roster={roster} />
		</aside>
	);
}

/** The strip, with each session's state read as the sidebar reads it. */
function Strip({
	roster,
	...rest
}: { roster: SeatRoster } & Omit<
	ComponentProps<typeof CollapsedStrip>,
	'seats' | 'unseated' | 'stateOf'
>) {
	const states = useSessionStates(roster);
	return (
		<CollapsedStrip
			seats={roster.seats}
			unseated={roster.unseated}
			pendingBySession={roster.pendingBySession}
			pendingUnattributed={roster.pendingUnattributed}
			stateOf={states.of}
			{...rest}
		/>
	);
}

/** The selected session, and what is known about it. Its own component so the
 *  clock and the activity it reads tick only while it is on screen. */
function Shown({ roster, onCollapse }: { roster: SeatRoster; onCollapse: () => void }) {
	const states = useSessionStates(roster);
	const subject = useSubject(roster);
	const target = useShellStore((s) => s.companion.activeTarget);
	const [menu, setMenu] = useState<MenuState | null>(null);
	const toggleKey = labelFor('companion.toggle');
	return (
		<>
			<SubjectHeader
				subject={subject}
				state={subject ? states.of(subject.key) : null}
				onMenu={(x, y) => {
					if (subject?.seat) setMenu({ kind: 'seat', seatId: subject.seat.id, x, y });
					else if (subject?.session) setMenu({ kind: 'session', id: subject.session.id, x, y });
				}}
			>
				<button
					type="button"
					onClick={onCollapse}
					aria-expanded={true}
					aria-label="Collapse Companion"
					title={toggleKey ? `Collapse to strip (${toggleKey})` : 'Collapse to strip'}
					className={ICON}
				>
					<ChevronRight className="h-4 w-4" aria-hidden="true" />
				</button>
			</SubjectHeader>
			<SessionPanel roster={roster} subject={subject} states={states} />
			{menu && (
				<SeatMenuHost menu={menu} roster={roster} target={target} onClose={() => setMenu(null)} />
			)}
		</>
	);
}

function CompanionResizeHandle({
	width,
	setWidth,
}: {
	width: number;
	setWidth: (n: number) => void;
}) {
	const startRef = useRef<{ x: number; w: number } | null>(null);

	function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
		e.preventDefault();
		(e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
		startRef.current = { x: e.clientX, w: width };
		document.body.style.cursor = 'col-resize';
		document.body.style.userSelect = 'none';
	}

	function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
		if (!startRef.current) return;
		// The Companion is on the right edge — dragging left grows it.
		const next = startRef.current.w - (e.clientX - startRef.current.x);
		setWidth(Math.max(COMPANION_MIN_WIDTH, Math.min(COMPANION_MAX_WIDTH, next)));
	}

	function onPointerUp(e: React.PointerEvent<HTMLDivElement>) {
		startRef.current = null;
		try {
			(e.currentTarget as HTMLDivElement).releasePointerCapture(e.pointerId);
		} catch {
			// ignore
		}
		document.body.style.cursor = '';
		document.body.style.userSelect = '';
	}

	// Keyboard alternative for the resize drag (←/→ 16 px).
	function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
		if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
		e.preventDefault();
		setWidth(width + (e.key === 'ArrowLeft' ? 16 : -16));
	}

	return (
		// biome-ignore lint/a11y/useSemanticElements: a focusable, draggable window splitter (WAI-ARIA separator pattern) — an <hr> is neither
		<div
			role="separator"
			aria-orientation="vertical"
			aria-label="Resize Companion"
			aria-valuenow={width}
			aria-valuemin={COMPANION_MIN_WIDTH}
			aria-valuemax={COMPANION_MAX_WIDTH}
			tabIndex={0}
			onPointerDown={onPointerDown}
			onPointerMove={onPointerMove}
			onPointerUp={onPointerUp}
			onPointerCancel={onPointerUp}
			onKeyDown={onKeyDown}
			className="absolute left-0 top-0 z-10 h-full w-1 -translate-x-1/2 cursor-col-resize hover:bg-[var(--primary-soft)] focus-visible:bg-[var(--primary)] focus-visible:outline-none"
		/>
	);
}
