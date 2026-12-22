// Which conversations there are, and whether the person has turned them on
// (`workspace.conversations`). State only: no drawing, and nothing from
// `src/conversation`, so the Companion may import this module (ADR-021).
//
// A plain store rather than a query: the tab strip, the iyke mirror and the
// phone (which boots without the router or a QueryClient) all read it.

import { useEffect } from 'react';
import { create } from 'zustand';

import { asKnownNotificationAction } from '@/lib/notifications/action-kind';
import { listen, type NotificationAction, sessionList, settingsReadFile } from '@/lib/tauri-cmd';
import type { SessionRow, SessionState } from '@/lib/transport/chat-client';

export const CONVERSATIONS_FIELD = 'workspace.conversations' as const;

/** The last answer the settings file gave, so the next start draws the right
 *  screen at once. */
const CACHE_KEY = 'ikenga.conversations.on';
const POLL_MS = 5_000;
const LIST_LIMIT = 200;

interface ConversationsState {
	enabled: boolean;
	/** Newest activity first; archived ones are left out. */
	rows: SessionRow[];
	loaded: boolean;
	error: string | null;
}

function cached(): boolean {
	try {
		return localStorage.getItem(CACHE_KEY) === '1';
	} catch {
		return false;
	}
}

export const useConversationsStore = create<ConversationsState>(() => ({
	enabled: cached(),
	rows: [],
	loaded: false,
	error: null,
}));

/** Read outside React. */
export function conversationsEnabled(): boolean {
	return useConversationsStore.getState().enabled;
}

/** Follow the switch in Settings at once, without waiting for the file. */
export function setConversationsEnabled(enabled: boolean): void {
	try {
		if (enabled) localStorage.setItem(CACHE_KEY, '1');
		else localStorage.removeItem(CACHE_KEY);
	} catch {
		// Storage blocked: the next start asks again.
	}
	if (useConversationsStore.getState().enabled !== enabled) {
		useConversationsStore.setState({ enabled });
	}
	if (enabled && watchers > 0) void refreshConversations();
}

/** Read the setting. A failed read keeps the last answer: inside someone
 *  else's share the personal settings are refused, and a dropped connection
 *  says nothing about what the person chose. */
export async function refreshConversationsSetting(): Promise<boolean> {
	try {
		const file = await settingsReadFile('personal', null);
		const on = (file?.effective as { workspace?: { conversations?: unknown } } | undefined)
			?.workspace?.conversations;
		if (file) setConversationsEnabled(on === true);
	} catch {
		// Keep the last answer.
	}
	return conversationsEnabled();
}

let settingWatched = false;

function watchSetting(): void {
	if (settingWatched) return;
	settingWatched = true;
	void refreshConversationsSetting();
	try {
		listen('settings://changed', () => void refreshConversationsSetting()).catch(() => {});
	} catch {
		// No event bus here (a test, or a browser without one).
	}
}

export function useConversationsEnabled(): boolean {
	useEffect(watchSetting, []);
	return useConversationsStore((s) => s.enabled);
}

// ─── The list ────────────────────────────────────────────────────────────────

let inFlight: Promise<void> | null = null;
/** Something changed while a read was under way, so its answer may be older. */
let overtaken = false;

export function refreshConversations(): Promise<void> {
	inFlight ??= sessionList({ limit: LIST_LIMIT })
		.then((rows) => {
			if (overtaken) return;
			useConversationsStore.setState({
				rows: Array.isArray(rows) ? rows : [],
				loaded: true,
				error: null,
			});
		})
		.catch((e: unknown) => {
			useConversationsStore.setState({
				loaded: true,
				error: e instanceof Error ? e.message : String(e),
			});
		})
		.finally(() => {
			inFlight = null;
			if (!overtaken) return;
			overtaken = false;
			return refreshConversations();
		});
	return inFlight;
}

/** Take in what an open conversation says about itself. */
export function updateConversation(row: SessionRow): void {
	const { rows } = useConversationsStore.getState();
	const was = rows.find((r) => r.id === row.id);
	const gone = row.archived_at !== null;
	const same = was
		? !gone && was.title === row.title && was.state === row.state && was.error === row.error
		: gone;
	if (same) return;
	if (inFlight) overtaken = true;
	useConversationsStore.setState({
		rows: gone
			? rows.filter((r) => r.id !== row.id)
			: was
				? rows.map((r) => (r.id === row.id ? row : r))
				: [row, ...rows],
	});
}

let watchers = 0;
let timer: ReturnType<typeof setInterval> | null = null;

function poll(): void {
	if (typeof document !== 'undefined' && document.hidden) return;
	if (conversationsEnabled()) void refreshConversations();
}

/** Keep the list fresh while anything shows it. One poll for all of them. */
function watchList(): () => void {
	watchers += 1;
	if (watchers === 1) {
		timer = setInterval(poll, POLL_MS);
		if (typeof document !== 'undefined') document.addEventListener('visibilitychange', poll);
		poll();
	}
	return () => {
		watchers -= 1;
		if (watchers > 0) return;
		if (timer) clearInterval(timer);
		timer = null;
		if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', poll);
	};
}

const NONE: SessionRow[] = [];

/** Every conversation, kept fresh while mounted. Empty while they are off. */
export function useConversations(): Pick<ConversationsState, 'rows' | 'loaded' | 'error'> {
	const enabled = useConversationsEnabled();
	useEffect(() => (enabled ? watchList() : undefined), [enabled]);
	const rows = useConversationsStore((s) => s.rows);
	const loaded = useConversationsStore((s) => s.loaded);
	const error = useConversationsStore((s) => s.error);
	return enabled ? { rows, loaded, error } : { rows: NONE, loaded: true, error: null };
}

export function conversationById(id: string): SessionRow | undefined {
	return useConversationsStore.getState().rows.find((r) => r.id === id);
}

/** Conversation keys and actions stay out of the lists while they are off. */
export function commandHidden(command: string): boolean {
	return command.startsWith('conversation.') && !conversationsEnabled();
}

// ─── Words ───────────────────────────────────────────────────────────────────

/** The pane id of a conversation that has not been started. */
export const NEW_CONVERSATION = 'new';

export function conversationTitle(row: Pick<SessionRow, 'title'> | undefined): string {
	return row?.title?.trim() || 'Untitled conversation';
}

/** A tab's name for a conversation. */
export function conversationTabTitle(sessionId: string, rows: readonly SessionRow[]): string {
	if (sessionId === NEW_CONVERSATION) return 'New session';
	const row = rows.find((r) => r.id === sessionId);
	return row ? conversationTitle(row) : 'Conversation';
}

export const STATE_WORD: Record<SessionState, string> = {
	starting: 'working',
	running: 'working',
	needs_you: 'needs you',
	idle: 'ready',
	failed: 'failed',
	interrupted: 'interrupted',
	parked: 'parked',
	in_terminal: 'in a terminal',
};

const RANK: Record<SessionState, number> = {
	needs_you: 0,
	failed: 1,
	interrupted: 2,
	starting: 3,
	running: 3,
	idle: 4,
	in_terminal: 5,
	parked: 6,
};

/** What waits on the person first; otherwise newest activity first. */
export function byAttention(rows: readonly SessionRow[]): SessionRow[] {
	return [...rows].sort((a, b) => RANK[a.state] - RANK[b.state]);
}

const slashes = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

export function isUnder(path: string | null | undefined, root: string | null | undefined): boolean {
	if (!path || !root) return false;
	const p = slashes(path);
	const r = slashes(root);
	return p === r || p.startsWith(`${r}/`);
}

/** The conversation a notification is about, if it is about one. */
export function notificationSessionId(
	action: NotificationAction | null | undefined
): string | null {
	const a = asKnownNotificationAction(action);
	if (a?.kind === 'open.session') return a.sessionId;
	if (a?.kind === 'permission.decide' && a.via === 'session') return a.sessionId;
	// A conversation that finished or failed says so as a run does.
	return a?.kind === 'open.chi_run' ? a.runId : null;
}

/** Whether a conversation belongs to a project: by the project it was started
 *  in, else by its folder. */
export function inProject(
	row: Pick<SessionRow, 'project_id' | 'cwd'>,
	project: { id: string; root_path: string | null }
): boolean {
	return row.project_id ? row.project_id === project.id : isUnder(row.cwd, project.root_path);
}

// ─── Conversation or terminal ────────────────────────────────────────────────

export type SessionKind = 'conversation' | 'terminal';
const KIND_KEY = 'ikenga.new-session.kind';

/** How the last session was started. */
export function lastSessionKind(): SessionKind {
	try {
		return localStorage.getItem(KIND_KEY) === 'terminal' ? 'terminal' : 'conversation';
	} catch {
		return 'conversation';
	}
}

export function rememberSessionKind(kind: SessionKind): void {
	try {
		localStorage.setItem(KIND_KEY, kind);
	} catch {
		// Storage blocked: the next one starts from the default.
	}
}

/** Test seam. */
export function resetConversationsForTests(state: Partial<ConversationsState> = {}): void {
	settingWatched = false;
	inFlight = null;
	overtaken = false;
	useConversationsStore.setState({
		enabled: false,
		rows: [],
		loaded: false,
		error: null,
		...state,
	});
}
