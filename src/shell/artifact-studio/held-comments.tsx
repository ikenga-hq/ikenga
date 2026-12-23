// Comments that wait for you to answer the session they are for. One sender in
// the app sends them (`HeldComments`, in the main window), whatever is open: a
// comment can be held from the plain viewer, and its page closed since.
//
// Browser storage is the one truth, shared by the windows and tabs on this
// device. Each change starts from what is stored, under a lock, so two of them
// never undo each other and a comment is claimed once. It is per device: another
// one neither sees nor sends what is held here.

import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { type Comment, commentGet } from '@/lib/tauri-cmd';
import { toast } from '@/lib/toast';
import { currentShare, onShareModeChange } from '@/lib/transport';
import { forgetText, keepText, keptText, onKeptText } from '@/lib/work-lists/kept-text';
import { errorText } from '@/lib/work-lists/words';
import { useCommentsChanged } from './comments';
import { asksYou, type SessionPlace, sendComment, usePlaces } from './send-to';

/** `was`: how the comment stood when it was held. One that was sent before can be
 *  sent again; only a change since then means that somebody dealt with it. */
export interface HeldFor {
	session: string;
	was: string;
}
/** By comment id. */
type Held = Readonly<Record<string, HeldFor>>;

const standing = (c: Comment): string =>
	JSON.stringify([c.status, c.sink, c.openingSessionId, c.acknowledgedAt]);
/** Of a comment that nobody has sent or started. */
const FRESH = JSON.stringify(['open', null, null, null]);

/** Numbers are per workspace, and a shared one is someone else's. */
function key(): string {
	const share = currentShare()?.projectKey;
	return share ? `comments-held.${share}` : 'comments-held';
}

function stored(): Held {
	const all = keptText<Record<string, HeldFor | string>>(key()) ?? {};
	return Object.fromEntries(
		Object.entries(all).map(([id, h]) => [
			id,
			// Only the session was kept at first, and only of new ones.
			typeof h === 'string' ? { session: h, was: FRESH } : h,
		])
	);
}
const useHeldStore = create<{ held: Held }>(() => ({ held: stored() }));
const reread = () => useHeldStore.setState({ held: stored() });
onKeptText(key, reread);
onShareModeChange(reread);
export const useHeld = () => useHeldStore((s) => s.held);

/** False once it couldn't be stored: what is held is then in this window only. */
let kept = true;

async function change(edit: (held: Held) => Held): Promise<void> {
	const run = () => {
		const held = edit(kept ? stored() : useHeldStore.getState().held);
		if (Object.keys(held).length > 0) kept = keepText(key(), held);
		else forgetText(key());
		useHeldStore.setState({ held });
	};
	if (navigator.locks) await navigator.locks.request('ikenga.comments-held', run);
	else run();
}

export const holdComment = (c: Comment, session: string) =>
	change((held) => ({ ...held, [c.id]: { session, was: standing(c) } }));

/** Take a comment out. False when it wasn't held for `session` (any, if not
 *  given): somebody else has taken it, or let it go. */
export async function letGo(id: number, session?: string): Promise<boolean> {
	let was = false;
	await change((held) => {
		const { [id]: at, ...rest } = held;
		was = at !== undefined && (session === undefined || at.session === session);
		return was ? rest : held;
	});
	return was;
}

/** Right after an answer, Claude often asks the next thing. */
const QUIET_FOR_MS = 2_000;
/** Before a comment that couldn't be looked up is tried again. */
const AGAIN_MS = 15_000;

const starts = (text: string) => (text.length > 40 ? `${text.slice(0, 40).trimEnd()}…` : text);

/** Send what is held for a session once it has asked nothing for a moment, one
 *  comment at a time. */
function useSendHeld() {
	const held = useHeld();
	const { place } = usePlaces();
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
		const waiting = Object.entries(held).filter(([, h]) => free(h.session));
		if (sending || waiting.length === 0) return;
		const due = (session: string) => (freeSince.current.get(session) ?? 0) + QUIET_FOR_MS;
		const [key, { session, was }] = waiting.reduce((a, b) =>
			due(b[1].session) < due(a[1].session) ? b : a
		);
		const id = Number(key);

		const send = async () => {
			let comment: Comment;
			try {
				comment = await commentGet(id);
			} catch (e) {
				if (errorText(e).includes('not found')) await letGo(id, session);
				else freeSince.current.set(session, Date.now() + AGAIN_MS);
				return;
			}
			// Somebody has done it, started on it or sent it since.
			if (comment.status === 'resolved' || standing(comment) !== was) {
				await letGo(id, session);
				return;
			}
			if (!free(session) || !(await letGo(id, session))) return;
			try {
				toast({ label: await sendComment(id, latest.current(session)) });
			} catch (e) {
				toast({
					label: `Comment “${starts(comment.text)}” not sent: ${errorText(e)}`,
					variant: 'error',
				});
			}
			// The next one waits as long again: this one may be asked about.
			freeSince.current.set(session, Date.now());
		};
		const timer = setTimeout(
			async () => {
				if (!free(session)) return;
				setSending(true);
				try {
					await send();
				} finally {
					setSending(false);
					changed();
				}
			},
			Math.max(0, due(session) - Date.now())
		);
		return () => clearTimeout(timer);
	}, [held, place, sending, changed]);
}

function Sender() {
	useSendHeld();
	return null;
}

/** Mounted once, in the main window. */
export function HeldComments() {
	return Object.keys(useHeld()).length > 0 ? <Sender /> : null;
}

/** Why a held comment is still here. */
export function waitsBecause(to: SessionPlace): string {
	if (!to.ready) return `Waits for Claude to run in ${to.name} again.`;
	if (to.unsure) return `Waits: can’t tell whether ${to.name} is asking you something.`;
	if (asksYou(to)) return `Goes to ${to.name} once you have answered it.`;
	return `Goes to ${to.name} in a moment.`;
}

export function resetHeldForTests() {
	kept = true;
	useHeldStore.setState({ held: stored() });
}
