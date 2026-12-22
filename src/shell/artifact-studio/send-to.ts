// Where a comment goes. It is always one named place, shown before it is sent:
// a session running Claude, a new run, or the clipboard.
//
// A session gets one typed line. If it is asking for permission, that line and
// its Enter would be taken as the answer, so the comment is held until you have
// answered (`held-comments.tsx`).

import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { routePin } from '@/lib/artifact/route-pin';
import { findLeaf } from '@/lib/panes/pane-reducer';
import { usePaneStore } from '@/lib/panes/pane-store';
import { sessionOf } from '@/lib/queries/needs-you';
import { ptyForegroundSnapshot, settingsGet, settingsSet } from '@/lib/tauri-cmd';
import { toast } from '@/lib/toast';
import { errorText } from '@/lib/work-lists/words';
import { seatSessionRef } from '@/shell/companion/seat-model';
import { useSeatRoster } from '@/shell/companion/seat-roster';
import { sessionName } from '@/shell/companion/seat-sessions';
import { type SessionState, useSessionStates } from '@/shell/companion/session-state';
import { useTerminalStore } from '@/terminal/session-store';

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

/** What is known of each session that a comment can go to. */
export function usePlaces() {
	const roster = useSeatRoster();
	const { of, now, needs } = useSessionStates(roster);
	const tabs = useTerminalStore((s) => s.tabs);
	const running = useQuery({
		queryKey: ['pty-foreground-snapshot'],
		queryFn: ptyForegroundSnapshot,
		refetchInterval: 5_000,
		retry: false,
	});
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
	return { place, sessions, now };
}

export function useSendTo(path: string, paneId: string | undefined) {
	const linked = useLinked(paneId);
	const { place, sessions, now } = usePlaces();
	const activeId = useTerminalStore((s) => s.activeId);
	const setting = useQuery({
		queryKey: ['artifact-studio', 'sink', path],
		queryFn: () => settingsGet(settingKey(path)),
		staleTime: 5_000,
	});
	const refreshSetting = setting.refetch;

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
