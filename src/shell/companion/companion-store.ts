// Companion store — the right-hand Chi Companion (was the Dock; WP-06, D-01).
//
// Owns the Companion's own UI state: strip ↔ expanded, width, the session
// tabs (parked terminal views — still `PaneView`s so tab drag between the
// Companion and the pane tree keeps working), the panel scope, the dispatch
// draft + focus requests, and the §5.6 permission queue with its undo window.
//
// The dispatch *target* is NOT here: it is G-STATE's
// `useShellStore.companion.activeTarget` (drafts/g-state.md). Selecting a
// session tab sets both the panel scope (here) and the target (there).
//
// The Companion renders state, never model prose (ADR-021). Nothing in this
// store holds a response, a transcript or streamed text.

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { PaneView } from '@/lib/panes/types';
import { cachedSeats } from '@/lib/queries/seats';
import { type CompanionTarget, useShellStore } from '@/lib/shell/shell-store';
import { claudePermissionRuleEdit, type PermissionAlwaysOffer } from '@/lib/tauri-cmd';
import { scopedPersistName } from '@/lib/window/window-context';
import { decideHookRequest } from '@/shell/notifications/actions';

export type CompanionState = 'collapsed' | 'expanded' | 'hidden';

/** Which session the Companion shows. Looking at a session never changes
 *  where instructions go: the dispatch target is its own choice, made in the
 *  target picker or with *Make dispatch target*. Not persisted. */
export type RailSelection =
	| { kind: 'seat'; seat_id: string }
	| { kind: 'session'; session_id: string };

export const COMPANION_MIN_WIDTH = 280;
export const COMPANION_MAX_WIDTH = 900;
export const COMPANION_DEFAULT_WIDTH = 372;

/** §5.6 — the undo window after a permission decision. The decision is held
 *  client-side for this long before it is posted, so "the engine has not yet
 *  acted" is true for the whole window by construction. */
export const PERMISSION_UNDO_MS = 5_000;
/** §5.2 — after the user collapses the Companion while a request is pending,
 *  further requests do not re-expand it for this long. */
export const PERMISSION_QUIET_MS = 60_000;
/** §5.6.6 — resolved cards kept for the session. */
export const PERMISSION_KEEP = 20;

export type PermissionDecision = 'allow' | 'always' | 'deny';

export interface PermissionCardEntry {
	/** The hooks bus request id (what `/iyke/hooks/decision` takes). */
	id: string;
	kind: 'permission' | 'tool_use';
	toolName: string;
	toolInput?: Record<string, unknown>;
	/** Short request text from the hook payload (the engine's ask, not prose). */
	prompt?: string;
	/** `ikenga_terminal_id` of the session that asked, when known. */
	sessionId?: string;
	/** The folder it asked from: says which project's file a rule goes in. */
	cwd?: string;
	/** The exact rule Always would save, once known. Without it there is no
	 *  Always, and `alwaysWhy` says why. */
	always?: PermissionAlwaysOffer;
	alwaysWhy?: string;
	arrivedAt: number;
	/** pending → undoable (decided, inside the 5 s window) → resolved. */
	status: 'pending' | 'undoable' | 'resolved';
	decision?: PermissionDecision;
	undoUntil?: number;
	/** The engine consumed a decision before ours landed (another surface or
	 *  the gate timeout) — the Undo control reads "Already applied". */
	appliedElsewhere?: boolean;
	/** The rule an "Always for this project" decision saved, and its file. */
	saved?: { rule: string; path: string };
	/** The decision was refused (routed to another device, already over, …):
	 *  the card reads "Not answered here", never as an answer. */
	refused?: boolean;
	error?: string;
}

interface CompanionStoreState {
	state: CompanionState;
	/** Session tabs. Named `tabs` for continuity with the drag machinery
	 *  (`drag-state.ts` `startDock(idx)` indexes into it). */
	tabs: PaneView[];
	activeIdx: number;
	width: number;

	/** Which session the scoped panels (cost, tool feed, permission inbox)
	 *  show. `null` → their empty state. Not persisted: session ids die with
	 *  the app, exactly like G-STATE's `activeTarget`. */
	panelScopeSessionId: string | null;
	/** The selected seat-rail row (WP-67). Not persisted. */
	railSelection: RailSelection | null;
	/** Dispatch input text. Lives here so "Hand to Chi" can pre-fill it. */
	draft: string;
	/** Something asked for the dispatch input to take focus; the dispatch bar
	 *  consumes it (on mount too — the request usually expands the Companion,
	 *  so the input does not exist yet when it is made). */
	focusPending: boolean;
	/** Something asked for the target picker to open; the picker consumes it. */
	pickerPending: boolean;

	permissions: PermissionCardEntry[];
	/** When the user last collapsed the Companion while a request was pending. */
	quietSince: number | null;

	setState: (s: CompanionState) => void;
	toggleExpanded: () => void;
	cycleState: () => void;
	setWidth: (n: number) => void;

	addTab: (view: PaneView) => void;
	closeTab: (idx: number) => void;
	switchTab: (idx: number) => void;
	/** Select a session tab: the panels show it. */
	selectSession: (idx: number) => void;
	togglePinned: (idx: number) => void;
	/** Pull a view in (e.g., from a pane drop). Expands and selects it. */
	appendView: (view: PaneView) => void;

	setPanelScope: (sessionId: string | null) => void;
	/** Show a session: the selection and what the panels read (`scope` = the
	 *  seat's session ref). */
	selectRail: (sel: RailSelection, scope: string | null) => void;
	setDraft: (text: string) => void;
	/** Expand and move focus to the dispatch input (⌘2, ⌘J-expand, ⌘⇧A). */
	focusDispatch: () => void;
	/** Expand and open the target picker (the scoped panels' empty action). */
	openTargetPicker: () => void;
	consumeFocus: () => void;
	consumePicker: () => void;

	receivePermission: (
		entry: Omit<PermissionCardEntry, 'status' | 'arrivedAt'> & {
			arrivedAt?: number;
		}
	) => void;
	resolvePermission: (id: string, decision: PermissionDecision) => void;
	/** What Always would save for `id`, or why it isn't offered. */
	setAlways: (id: string, found: { offer: PermissionAlwaysOffer | null; why: string | null }) => void;
	undoPermission: (id: string) => void;
	/** The hooks bus reported a decision for `id` (ours or anyone's). */
	permissionDecided: (id: string, decision: string) => void;
}

// The strip ↔ expanded toggle. `hidden` is deliberately NOT in the cycle: it
// renders nothing at all, so cycling into it strands the Companion with no
// affordance to get it back. It stays a programmatic state (`setState`).
const STATE_CYCLE: CompanionState[] = ['collapsed', 'expanded'];

const clampWidth = (n: number) =>
	Math.max(COMPANION_MIN_WIDTH, Math.min(COMPANION_MAX_WIDTH, Math.round(n)));

// Commit timers for decisions inside their undo window. Module-level: they
// are not state, and must never be persisted.
const commitTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearCommitTimer(id: string) {
	const t = commitTimers.get(id);
	if (t) clearTimeout(t);
	commitTimers.delete(id);
}

function hasPending(perms: PermissionCardEntry[]) {
	return perms.some((p) => p.status === 'pending');
}

function scopeFor(view: PaneView | undefined): string | null {
	return view?.kind === 'terminal' ? view.sessionId : null;
}

export const useCompanionStore = create<CompanionStoreState>()(
	persist(
		(set, get) => {
			const patchCard = (id: string, patch: Partial<PermissionCardEntry>) =>
				set((s) => ({
					permissions: s.permissions.map((p) => (p.id === id ? { ...p, ...patch } : p)),
				}));

			async function commit(id: string) {
				commitTimers.delete(id);
				const card = get().permissions.find((p) => p.id === id);
				if (!card || card.status !== 'undoable' || !card.decision) return;
				patchCard(id, { status: 'resolved', undoUntil: undefined });
				try {
					// G-ACCESS §5.5 (review WP75-R10): through `permission_decide`
					// when the ask's row is recorded, else the checked hooks
					// route — a refusal (e.g. `routing_refused`, §5.1) is shown,
					// never presented as an answer.
					const refused = await decideHookRequest(
						id,
						card.decision === 'deny' ? 'denied' : 'approved'
					);
					if (refused) {
						patchCard(id, { decision: undefined, refused: true, error: refused });
						return;
					}
					// "Always": the rule is written only once the decision was
					// taken (review WP78a-R1) — a refused decision must not
					// leave a rule that answers every later ask (§5.1). It is
					// the rule the card showed, in the file it named.
					if (card.decision === 'always' && card.always) {
						const { rule, path, projectId } = card.always;
						try {
							await claudePermissionRuleEdit({
								projectId,
								file: 'local',
								list: 'allow',
								op: 'add',
								rule,
							});
							patchCard(id, { saved: { rule, path } });
						} catch (e) {
							// This one time was allowed all the same.
							const why = e instanceof Error ? e.message : String(e);
							patchCard(id, { decision: 'allow', error: `The rule wasn’t saved: ${why}` });
						}
					}
				} catch (e) {
					patchCard(id, { error: e instanceof Error ? e.message : String(e) });
				}
			}

			return {
				state: 'collapsed',
				tabs: [],
				activeIdx: 0,
				width: COMPANION_DEFAULT_WIDTH,
				panelScopeSessionId: null,
				railSelection: null,
				draft: '',
				focusPending: false,
				pickerPending: false,
				permissions: [],
				quietSince: null,

				setState: (state) =>
					set((s) => ({
						state,
						quietSince:
							state === 'collapsed' && s.state === 'expanded' && hasPending(s.permissions)
								? Date.now()
								: s.quietSince,
					})),
				toggleExpanded: () => get().setState(get().state === 'expanded' ? 'collapsed' : 'expanded'),
				cycleState: () => {
					const i = STATE_CYCLE.indexOf(get().state);
					const next = STATE_CYCLE[(i + 1) % STATE_CYCLE.length];
					get().setState(next);
					// §5.2: ⌘J lands focus on the dispatch input when it expands.
					if (next === 'expanded') set({ focusPending: true });
				},
				setWidth: (n) => set({ width: clampWidth(n) }),

				addTab: (view) => get().appendView(view),
				closeTab: (idx) =>
					set((s) => {
						const closed = s.tabs[idx];
						const tabs = s.tabs.filter((_, i) => i !== idx);
						const activeIdx = tabs.length === 0 ? 0 : Math.min(s.activeIdx, tabs.length - 1);
						// Closing the scoped session's tab clears the scope; it never
						// kills the PTY (spec §3.11 #66).
						const scopeGone = scopeFor(closed) === s.panelScopeSessionId;
						return {
							tabs,
							activeIdx,
							panelScopeSessionId: scopeGone ? null : s.panelScopeSessionId,
						};
					}),
				switchTab: (idx) => set({ activeIdx: idx }),
				selectSession: (idx) => {
					const view = get().tabs[idx];
					if (!view) return;
					const scope = scopeFor(view);
					set({ activeIdx: idx, panelScopeSessionId: scope });
					if (scope) set({ railSelection: { kind: 'session', session_id: scope } });
				},
				togglePinned: (idx) =>
					set((s) => ({
						tabs: s.tabs.map((t, i) => (i === idx ? { ...t, pinned: !t.pinned } : t)),
					})),
				appendView: (view) => {
					const s = get();
					// A session is one tab: re-dropping the same terminal selects it.
					const existing =
						view.kind === 'terminal'
							? s.tabs.findIndex((t) => t.kind === 'terminal' && t.sessionId === view.sessionId)
							: -1;
					if (existing < 0) set({ tabs: [...s.tabs, view] });
					set({ state: 'expanded' });
					get().selectSession(existing >= 0 ? existing : get().tabs.length - 1);
				},

				setPanelScope: (panelScopeSessionId) => set({ panelScopeSessionId }),
				selectRail: (sel, scope) => set({ railSelection: sel, panelScopeSessionId: scope }),
				setDraft: (draft) => set({ draft }),
				focusDispatch: () => set({ state: 'expanded', focusPending: true }),
				openTargetPicker: () => set({ state: 'expanded', pickerPending: true }),
				consumeFocus: () => set({ focusPending: false }),
				consumePicker: () => set({ pickerPending: false }),

				receivePermission: (entry) => {
					const s = get();
					if (s.permissions.some((p) => p.id === entry.id)) return;
					const card: PermissionCardEntry = {
						...entry,
						arrivedAt: entry.arrivedAt ?? Date.now(),
						status: 'pending',
					};
					const now = Date.now();
					const quiet = s.quietSince != null && now - s.quietSince < PERMISSION_QUIET_MS;
					set({
						permissions: [card, ...s.permissions].slice(0, PERMISSION_KEEP),
						// §5.2: auto-expand once per quiet period. Never touches focus.
						state: s.state !== 'expanded' && !quiet ? 'expanded' : s.state,
						// Coming forward for this request, or with nothing on show yet:
						// show whose it is. Never switch away from a session on show.
						...(((s.state !== 'expanded' && !quiet) || !s.railSelection) && card.sessionId
							? {
									railSelection: { kind: 'session' as const, session_id: card.sessionId },
									panelScopeSessionId: card.sessionId,
								}
							: {}),
					});
				},
				setAlways: (id, { offer, why }) =>
					patchCard(id, { always: offer ?? undefined, alwaysWhy: offer ? undefined : (why ?? undefined) }),
				resolvePermission: (id, decision) => {
					const card = get().permissions.find((p) => p.id === id);
					if (!card || card.status !== 'pending') return;
					// Never a wider rule in place of one that can't be written.
					if (decision === 'always' && !card.always) return;
					clearCommitTimer(id);
					patchCard(id, {
						status: 'undoable',
						decision,
						undoUntil: Date.now() + PERMISSION_UNDO_MS,
					});
					commitTimers.set(
						id,
						setTimeout(() => void commit(id), PERMISSION_UNDO_MS)
					);
				},
				undoPermission: (id) => {
					const card = get().permissions.find((p) => p.id === id);
					if (!card || card.status !== 'undoable' || card.appliedElsewhere) return;
					clearCommitTimer(id);
					patchCard(id, { status: 'pending', decision: undefined, undoUntil: undefined });
				},
				permissionDecided: (id, decision) => {
					const card = get().permissions.find((p) => p.id === id);
					if (!card || card.status === 'resolved') return;
					// Someone else's decision (or the end of the wait) reached the engine
					// first: ours can no longer apply, and Undo would be a lie.
					clearCommitTimer(id);
					patchCard(id, {
						status: 'resolved',
						undoUntil: undefined,
						appliedElsewhere: true,
						...(card.decision === 'always'
							? { error: 'It was answered elsewhere first, so the rule wasn’t saved.' }
							: {}),
						// `ended`: over with nothing decided, so it is neither.
						decision:
							decision === 'approved'
								? 'allow'
								: decision === 'denied'
									? 'deny'
									: undefined,
					});
				},
			};
		},
		{
			// Window-namespaced (plans/multi-window WP-05). Name kept from the
			// Dock era so existing users keep their width / parked tabs, and so
			// Settings → Clear data (`clear-data.tsx`) still finds it.
			name: scopedPersistName('ikenga-dock'),
			version: 4,
			partialize: (s) => ({
				state: s.state,
				tabs: s.tabs,
				activeIdx: s.activeIdx,
				width: s.width,
			}),
			migrate: (persisted: unknown, version) => {
				const p = (persisted ?? {}) as Record<string, unknown>;
				if (version < 2) {
					// v1 had a 'wide' state — collapse it into 'expanded'.
					if (p.state === 'wide') p.state = 'expanded';
					if (p.width == null) p.width = COMPANION_DEFAULT_WIDTH;
				}
				if (version < 3) {
					// v2 could cycle into 'hidden', which renders nothing.
					if (p.state === 'hidden') p.state = 'collapsed';
				}
				if (version < 4) {
					// v4 (WP-06): the Dock became the Companion, whose minimum is
					// wider than the Dock's 240 px.
					if (typeof p.width === 'number') p.width = clampWidth(p.width);
				}
				return p as unknown as CompanionStoreState;
			},
		}
	)
);

/** Expand the Companion and focus its dispatch input — what ⌘2 / the
 *  `ikenga:companion-focus` window event do (spec §5.2). */
export function focusCompanion(): void {
	useCompanionStore.getState().focusDispatch();
}

/**
 * "Hand to Chi" — a NEW action (none existed before WP-06), exported for
 * WP-04's context menus. Expands the Companion, pre-fills the dispatch input
 * with the handed-off context and focuses it (spec §5.2). It never sends:
 * the user reads, edits and presses Enter.
 */
export function handToChi(text: string): void {
	const s = useCompanionStore.getState();
	s.setDraft(text);
	s.focusDispatch();
}

/**
 * G-SEATS §9.1 / pin P-3: seats are per project (DEC-68), so after a project
 * switch a seat target whose seat isn't in the new project's roster resets to
 * the default target. Seat ids are unique across projects, so an unloaded
 * roster can't hold it either. Every other target is kept.
 */
export function targetAfterProjectSwitch(
	target: CompanionTarget,
	roster: readonly { id: string }[] | undefined
): CompanionTarget {
	if (target.kind !== 'seat') return target;
	if (roster?.some((seat) => seat.id === target.seat_id)) return target;
	return { kind: 'new', engine_id: null };
}

if (typeof useShellStore.subscribe === 'function') {
	useShellStore.subscribe((state, prev) => {
		if (!prev || state.activeProject.id === prev.activeProject.id) return;
		const target = state.companion.activeTarget;
		const seats = cachedSeats(state.activeProject.id);
		const next = targetAfterProjectSwitch(target, seats);
		if (next !== target) state.setCompanionTarget(next);
		// A seat of the project left behind can't stay on show either.
		const sel = useCompanionStore.getState().railSelection;
		if (sel?.kind === 'seat' && !seats?.some((seat) => seat.id === sel.seat_id)) {
			useCompanionStore.setState({ railSelection: null, panelScopeSessionId: null });
		}
	});
}

/** Test seam: drop every pending undo timer. */
export function __resetCompanionTimersForTests(): void {
	for (const id of Array.from(commitTimers.keys())) clearCommitTimer(id);
}
