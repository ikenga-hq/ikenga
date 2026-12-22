// Where a comment goes. It is always one named place, shown before it is sent:
// a session running Claude, a new run, or the clipboard.
//
// A session gets one typed line. If it is asking for permission, that line and
// its Enter would be taken as the answer, so the comment is held until you have
// answered (`useSendHeld`).

import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { routePin } from '@/lib/artifact/route-pin';
import { findLeaf } from '@/lib/panes/pane-reducer';
import { usePaneStore } from '@/lib/panes/pane-store';
import { sessionOf } from '@/lib/queries/needs-you';
import { ptyForegroundSnapshot, settingsGet, settingsSet } from '@/lib/tauri-cmd';
import { toast } from '@/lib/toast';
import { forgetText, keepText, keptText } from '@/lib/work-lists/kept-text';
import { errorText } from '@/lib/work-lists/words';
import { seatSessionRef } from '@/shell/companion/seat-model';
import { useSeatRoster } from '@/shell/companion/seat-roster';
import { sessionName } from '@/shell/companion/seat-sessions';
import { type SessionState, useSessionStates } from '@/shell/companion/session-state';
import { useTerminalStore } from '@/terminal/session-store';
import { useCommentsChanged } from './comments';

export interface SessionPlace {
	kind: 'session';
	/** Its terminal's id, which outlives a restart. */
	id: string;
	ptyId: string | null;
	name: string;
	state: SessionState;
	/** Claude is what runs in it now: only then does it get comments. */
	ready: boolean;
	/** What waits for you couldn't be read, so it may be asking. */
	unsure: boolean;
}
export type Place = SessionPlace | { kind: 'run' } | { kind: 'copy' };

export const placeName = (p: Place) =>
	p.kind === 'session' ? p.name : p.kind === 'run' ? 'a new run' : 'the clipboard';

export const asksYou = (p: Place): boolean => p.kind === 'session' && p.state.requests.length > 0;

const settingKey = (path: string) => `artifact-studio.sink.${path}`;

/** The studio remembers its session with its tab; `null` in any other pane. */
function useLinked(paneId: string | undefined) {
	return usePaneStore((s) => {
		const leaf = paneId ? findLeaf(s.root, paneId) : null;
		const view = leaf?.tabs[leaf.activeTabIdx];
		return view?.kind === 'artifact-studio' ? (view.attachedTerminalId ?? '') : null;
	});
}

export function useSendTo(path: string, paneId: string | undefined) {
	const linked = useLinked(paneId);
	const roster = useSeatRoster();
	const { of, now, needs } = useSessionStates(roster);
	const tabs = useTerminalStore((s) => s.tabs);
	const activeId = useTerminalStore((s) => s.activeId);
	const running = useQuery({
		queryKey: ['pty-foreground-snapshot'],
		queryFn: ptyForegroundSnapshot,
		refetchInterval: 5_000,
		retry: false,
	});
	const setting = useQuery({
		queryKey: ['artifact-studio', 'sink', path],
		queryFn: () => settingsGet(settingKey(path)),
		staleTime: 5_000,
	});
	const refreshSetting = setting.refetch;

	const place = useCallback(
		(id: string): SessionPlace => {
			const tab = tabs.find((t) => t.id === id);
			const seat = roster.seats.find((s) => seatSessionRef(s) === id);
			const state = of(seat ? `seat:${seat.id}` : `session:${id}`);
			// One started by hand in a shell is in no roster, and can ask all the same.
			const asked = needs.rows.filter((r) => r.kind === 'permission' && sessionOf(r) === id);
			return {
				kind: 'session',
				id,
				ptyId: tab?.ptyId ?? null,
				name: seat ? `@${seat.name}` : sessionName(id).replace(/^s/, 'S'),
				state: asked.length > state.requests.length ? { ...state, requests: asked } : state,
				unsure: needs.state !== 'ready',
				ready: Boolean(tab?.ptyId && running.data?.[tab.ptyId]?.name.startsWith('claude')),
			};
		},
		[tabs, roster.seats, of, needs, running.data]
	);
	const sessions = useMemo(
		() => tabs.map((t) => place(t.id)).filter((p) => p.ready),
		[tabs, place]
	);

	const saved = setting.data ?? '';
	const to: Place = linked
		? place(linked)
		: saved === 'chi'
			? { kind: 'run' }
			: saved === 'clipboard'
				? { kind: 'copy' }
				: (sessions.find((s) => saved === `terminal:${s.ptyId}`) ??
					sessions.find((s) => s.id === activeId) ??
					sessions[0] ?? { kind: 'copy' });

	const choose = useCallback(
		async (p: Place) => {
			const panes = usePaneStore.getState();
			if (paneId && linked !== null) {
				panes.setStudioAttachedTerminal(paneId, p.kind === 'session' ? p.id : null);
			}
			try {
				await settingsSet(
					settingKey(path),
					p.kind === 'session' ? `terminal:${p.ptyId}` : p.kind === 'run' ? 'chi' : 'clipboard'
				);
				await refreshSetting();
			} catch (e) {
				if (p.kind !== 'session') {
					toast({ label: `Couldn’t remember that: ${errorText(e)}`, variant: 'error' });
				}
			}
		},
		[path, paneId, linked, refreshSetting]
	);

	return { to, sessions, choose, place, now, linked: linked || null };
}

/** Send comment `id`. Resolves to what became of it; rejects with why not. */
export async function sendComment(id: number, to: Place): Promise<string> {
	if (to.kind !== 'session') {
		const sent = await routePin({ id, overrideSink: to.kind === 'run' ? 'chi' : 'clipboard' });
		if (to.kind === 'run') return 'A new run is on it.';
		if (!sent.copied) throw new Error('The clipboard didn’t take it.');
		return 'Copied. Paste it where an agent reads it.';
	}
	if (to.unsure) {
		throw new Error(`Couldn’t tell whether ${to.name} is waiting for your answer.`);
	}
	// Asked again now: Claude may have left since, and the line would then go to
	// whatever runs there, or to another session.
	const there = to.ptyId ? (await ptyForegroundSnapshot())[to.ptyId]?.name : undefined;
	if (!there?.startsWith('claude')) throw new Error(`${to.name} isn’t running Claude now.`);
	const sent = await routePin({ id, overrideSink: 'terminal', preferredPtyId: to.ptyId });
	if (sent.sink !== 'terminal') throw new Error(`${to.name} isn’t running Claude now.`);
	if (sent.ptyId !== to.ptyId) throw new Error('It went to another session running Claude.');
	return `Sent to ${to.name}.`;
}

// ─── Held until you have answered ───────────────────────────────────────────

/** Comment id → the session it is for. Kept through a restart. */
type Held = Readonly<Record<string, string>>;
const HELD = 'comments-held';
const useHeldStore = create<{ held: Held }>(() => ({ held: keptText<Held>(HELD) ?? {} }));

function setHeld(held: Held) {
	useHeldStore.setState({ held });
	if (Object.keys(held).length > 0) keepText(HELD, held);
	else forgetText(HELD);
}
export const holdComment = (id: number, session: string) =>
	setHeld({ ...useHeldStore.getState().held, [id]: session });
export function letGo(id: number) {
	const { [id]: was, ...rest } = useHeldStore.getState().held;
	if (was !== undefined) setHeld(rest);
}
export const useHeld = () => useHeldStore((s) => s.held);

/** Right after an answer, Claude often asks the next thing. */
const QUIET_FOR_MS = 2_000;

/** While the studio is open: send what was held for a session, once it has
 *  asked nothing for a moment, and one comment at a time. */
export function useSendHeld(ids: readonly number[], place: (session: string) => SessionPlace) {
	const held = useHeld();
	const changed = useCommentsChanged();
	const [sending, setSending] = useState(false);
	/** Session → since when it could take one. */
	const freeSince = useRef(new Map<string, number>());
	const latest = useRef(place);
	latest.current = place;

	useEffect(() => {
		const free = (session: string) => {
			const to = latest.current(session);
			const can = to.ready && !to.unsure && !asksYou(to);
			if (!can) freeSince.current.delete(session);
			else if (!freeSince.current.has(session)) freeSince.current.set(session, Date.now());
			return can;
		};
		const waiting = ids.filter((id) => held[id] !== undefined && free(held[id] as string));
		if (sending || waiting.length === 0) return;
		const due = (id: number) => (freeSince.current.get(held[id] as string) ?? 0) + QUIET_FOR_MS;
		const id = waiting.reduce((a, b) => (due(b) < due(a) ? b : a));
		const session = held[id] as string;
		const timer = setTimeout(
			async () => {
				if (!free(session)) return;
				setSending(true);
				letGo(id);
				try {
					toast({ label: await sendComment(id, latest.current(session)) });
				} catch (e) {
					toast({ label: `Comment not sent: ${errorText(e)}`, variant: 'error' });
				} finally {
					// The next one waits as long again: this one may be asked about.
					freeSince.current.set(session, Date.now());
					setSending(false);
					changed();
				}
			},
			Math.max(0, due(id) - Date.now())
		);
		return () => clearTimeout(timer);
	}, [ids, held, place, sending, changed]);
}

/** Why a held comment is still here. */
export function waitsBecause(to: SessionPlace): string {
	if (!to.ready) return `Waits for Claude to run in ${to.name} again.`;
	if (to.unsure) return `Waits: can’t tell whether ${to.name} is asking you something.`;
	if (asksYou(to)) return `Goes to ${to.name} once you have answered it.`;
	return `Goes to ${to.name} in a moment.`;
}

export function resetHeldForTests() {
	useHeldStore.setState({ held: {} });
}
