// Where each group of results comes from. Every group stands on its own: one
// that is slow or fails says so and leaves the others as they are.

import { useQueries, useQuery } from '@tanstack/react-query';
import {
	AppWindow,
	FileText,
	Folder,
	type LucideIcon,
	MessageSquareText,
	SlidersHorizontal,
	SquareTerminal,
} from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { isUnderProjectRoot } from '@/lib/paths/project-root';
import { usePaneStore } from '@/lib/panes/pane-store';
import { requestSentence, terminalOf, useNeedsYou } from '@/lib/queries/needs-you';
import { projectArtifactsQueryOptions } from '@/lib/queries/project-artifacts';
import { queryKeys } from '@/lib/query-keys';
import { formatRelativeTime } from '@/lib/relative-time';
import { useFilesStore } from '@/lib/shell/files-store';
import { useShellStore } from '@/lib/shell/shell-store';
import { type ArtifactRow, chiList, fsKind, fsSearch } from '@/lib/tauri-cmd';
import { toast } from '@/lib/toast';
import { currentShare } from '@/lib/transport';
import type { SessionRow } from '@/lib/transport/chat-client';
import { useNow } from '@/lib/use-now';
import { atName, engineShort } from '@/shell/companion/seat-model';
import { useSeatRoster } from '@/shell/companion/seat-roster';
import { stateName, useSessionStates } from '@/shell/companion/session-state';
import { openConversation } from '@/shell/conversations/open';
import { type ConversationSearch, useConversationSearch } from '@/shell/conversations/search';
import {
	conversationTitle,
	inProject,
	refreshConversations,
	STATE_WORD,
	useConversations,
} from '@/shell/conversations/store';
import {
	useBelongsToProject,
	useProjectConversations,
	useProjectSessions,
} from '@/shell/explorer/sections/sessions';
import { type OpenSession, type PastSession, useSessions } from '@/shell/home/home-data';
import { resumePast } from '@/shell/home/resume';
import { doingText, pastText } from '@/shell/home/words';
import { StateMark } from '@/shell/notifications/needs-you-row';
import {
	type PaletteActions,
	type PaletteActionsOptions,
	usePaletteActions,
} from '@/shell/palette-actions';
import { sharedArtifactEntry } from '@/shell/people/share-landing';
import { SETTINGS_SECTIONS, settingsRoute } from '@/shell/settings/nav';
import { notHere, searchSettings, settingsHitPath } from '@/shell/settings/search';
import { useTerminalStore } from '@/terminal/session-store';
import { useTerminalTitles } from '@/terminal/use-terminal-titles';
import { listViewerRecents } from '@/viewer/lib/recents';
import { fileName, folderIn, type GroupId, orderFiles, rank, type SearchText } from './match';
import {
	openBeside,
	openHere,
	openMessage,
	openPath,
	openSession,
	resumeClaude,
	showSeat,
} from './open';

export interface Hit {
	id: string;
	label: string;
	detail?: string;
	/** More words that find it, never shown. */
	also?: string;
	mark: ReactNode;
	shortcut?: string;
	/** What Enter does. */
	verb: string;
	disabled?: boolean;
	run: () => void;
	beside?: () => void;
	/** Marks the typed text as one piece, as the file search matched it. */
	phrase?: boolean;
	/** The label already cut where it matches. */
	pieces?: { text: string; hit?: boolean }[];
}

export interface Group {
	id: GroupId;
	title: string;
	hits: Hit[];
	/** How many there are in all. */
	total: number;
	/** The search stopped counting at `total`. */
	atLeast: boolean;
}

/** Something that couldn't be read. */
export interface Trouble {
	group: GroupId;
	what: string;
	why: string | null;
	retry: () => void;
}

export interface Results {
	groups: Group[];
	troubles: Trouble[];
	/** Groups still on their way. */
	pending: GroupId[];
}

const LIMIT: Readonly<Record<GroupId, number>> = {
	sessions: 5,
	conversations: 5,
	messages: 5,
	files: 8,
	artifacts: 5,
	actions: 8,
	settings: 4,
};
/** With the list kept to one group there is room for more of it. */
const LIMIT_ALONE = 50;
export const FILE_SEARCH_WAIT_MS = 120;

/** Acts a tick after closing, so focus going back never lands on top of it. */
const closingFirst = (close: () => void) => (run: () => void) => () => {
	close();
	setTimeout(run, 0);
};

const errorText = (e: unknown) => (e == null ? null : e instanceof Error ? e.message : String(e));

function RowIcon({ icon: Icon }: { icon: LucideIcon }) {
	return <Icon aria-hidden strokeWidth={1.6} className="h-4 w-4 text-muted-foreground" />;
}

// ─── Sessions ───────────────────────────────────────────────────────────────

function useSessionHits(close: () => void) {
	const now = useNow(10_000);
	const needs = useNeedsYou();
	const sessions = useSessions(needs.rows, now);
	const projectId = useShellStore((s) => s.activeProjectId);
	const { mine } = useProjectSessions(projectId);
	const roster = useSeatRoster();
	const states = useSessionStates(roster);
	const { rows: talks } = useConversations();
	const titleOf = useTerminalTitles();
	const seatOf = (terminalId: string) =>
		roster.seats.find(
			(s) => s.session?.kind === 'terminal' && s.session.terminal_id === terminalId
		);

	const then = closingFirst(close);
	const openHit = (s: OpenSession, detail: string, mark: ReactNode): Hit => {
		const { terminalId, conversationId } = s;
		return {
			id: `session:${s.key}`,
			label: s.about ? `${s.name} · ${s.about}` : s.name,
			detail,
			also: `${s.engine} session`,
			mark,
			verb: 'Open',
			run: then(() =>
				terminalId
					? openSession(terminalId, seatOf(terminalId), false)
					: conversationId
						? openConversation(conversationId)
						: usePaneStore.getState().navigateFocused('/automations?view=runs')
			),
			beside: then(() =>
				terminalId
					? openSession(terminalId, seatOf(terminalId), true)
					: conversationId
						? openBeside({ kind: 'conversation', sessionId: conversationId })
						: openBeside({ kind: 'route', path: '/automations?view=runs' })
			),
		};
	};

	const seated = new Set(
		roster.seats.map((s) => (s.session?.kind === 'run' ? s.session.run_id : null))
	);
	const recent: Hit[] = [
		...sessions.waiting.map((s) => {
			const ask = needs.rows.find((r) => terminalOf(r) === s.terminalId);
			const says = ask ? requestSentence(ask).replace(/^is /, '') : 'asking in its terminal';
			return openHit(s, says, <StateMark kind="waiting" />);
		}),
		// A conversation in no seat has its own group.
		...sessions.open
			.filter((s) => !s.conversationId || seated.has(s.key))
			.map((s) =>
				openHit(
					s,
					`${s.engine} · ${doingText(s.doing, now)}`,
					<StateMark kind={s.doing.kind === 'working' ? 'working' : 'done'} />
				)
			),
	];
	const known = new Set(recent.map((h) => h.id));
	for (const t of mine) {
		const id = `session:${t.id}`;
		if (known.has(id) || (t.status !== 'running' && t.status !== 'spawning')) continue;
		known.add(id);
		recent.push({
			id,
			label: titleOf(t.id)?.label ?? t.title,
			detail: 'terminal',
			also: `shell ${t.title} ${t.spec.cwd}`,
			mark: <RowIcon icon={SquareTerminal} />,
			verb: 'Open',
			run: then(() => openSession(t.id, undefined, false)),
			beside: then(() => openSession(t.id, undefined, true)),
		});
	}
	const past = new Set(sessions.past.map((p) => p.ref));
	// Seats the lists above don't cover: a run between turns, or nothing at all.
	const seats = roster.seats
		.filter((seat) => {
			const s = seat.session;
			const ref = s && (s.kind === 'terminal' ? s.terminal_id : s.run_id);
			return !(ref && (known.has(`session:${ref}`) || past.has(ref)));
		})
		.map((seat) => {
			const state = states.of(`seat:${seat.id}`);
			const run = seat.session?.kind === 'run' ? seat.session.run_id : null;
			const talk = run && talks.some((c) => c.id === run) ? run : null;
			const hit: Hit = {
				id: `seat:${seat.id}`,
				label: state.task ? `${atName(seat.name)} · ${state.task}` : atName(seat.name),
				detail: `${engineShort(seat.engine_id)} · ${stateName(state)}`,
				also: 'seat session',
				mark: (
					<StateMark
						kind={
							state.failure
								? 'failed'
								: state.group === 'needs'
									? 'waiting'
									: state.group === 'working'
										? 'working'
										: 'done'
						}
					/>
				),
				verb: talk ? 'Open' : 'Show',
				run: then(() => (talk ? openConversation(talk) : showSeat(seat))),
				beside: talk
					? then(() => openBeside({ kind: 'conversation', sessionId: talk }))
					: undefined,
			};
			return { hit, over: state.group === 'quiet' && state.doing.kind === 'over' };
		});
	recent.push(...seats.filter((s) => !s.over).map((s) => s.hit));
	for (const p of sessions.past) {
		const broke = 'seat' in p.resume && states.of(`seat:${p.resume.seat.id}`).failure !== null;
		const failed = (e: unknown) =>
			toast({ label: `Couldn't resume ${p.name}: ${errorText(e)}`, variant: 'error' });
		recent.push({
			id: `past:${p.key}`,
			label: p.about ? `${p.name} · ${p.about}` : p.name,
			detail: broke ? `failed · ${pastText(p, now)}` : pastText(p, now),
			also: 'session resume',
			mark: <StateMark kind={broke ? 'failed' : 'done'} />,
			verb: 'Resume',
			run: then(() => void resumePast(p).catch(failed)),
			beside: then(
				() =>
					void resumePast(p)
						.then(
							(id) => id && openSession(id, 'seat' in p.resume ? p.resume.seat : undefined, true)
						)
						.catch(failed)
			),
		});
	}
	const finished = useFinishedClaude(sessions.past, close, now);
	return {
		recent,
		all: [...recent, ...seats.filter((s) => s.over).map((s) => s.hit), ...finished],
		sessions,
		seated,
	};
}

/** Claude sessions whose terminal is gone. They are found by the name Claude
 *  gave them; what was said in them isn't searched. */
function useFinishedClaude(past: readonly PastSession[], close: () => void, now: number): Hit[] {
	const isMine = useBelongsToProject(useShellStore((s) => s.activeProjectId));
	const tabs = useTerminalStore((s) => s.tabs);
	// The list Home keeps fresh; this only looks at it.
	const { data: runs } = useQuery({
		queryKey: queryKeys.home.runs(),
		queryFn: () => chiList(null, 200),
		enabled: false,
	});
	if (currentShare()) return [];
	const known = new Set<string | null | undefined>(past.map((p) => p.ref));
	for (const t of tabs) known.add(t.claudeSessionId).add(t.lastClaudeSessionId);
	const then = closingFirst(close);
	return (runs ?? []).flatMap((r) => {
		const { cwd, brief } = r;
		// Not a run: its id is Claude's own.
		const terminal = r.engine_id === 'claude-code' && r.external_id === r.run_id;
		if (!terminal || !brief || !cwd || known.has(r.run_id) || !isMine(cwd)) return [];
		const at = Date.parse(r.last_seen_at ?? '');
		return {
			id: `claude:${r.run_id}`,
			label: brief,
			detail: ['claude in a terminal', Number.isFinite(at) && formatRelativeTime(at, now)]
				.filter(Boolean)
				.join(' · '),
			also: 'session resume',
			mark: <StateMark kind="done" />,
			verb: 'Resume',
			run: then(() => resumeClaude(r.run_id, cwd, brief, false)),
			beside: then(() => resumeClaude(r.run_id, cwd, brief, true)),
		};
	});
}

// ─── Conversations ──────────────────────────────────────────────────────────

/** The ones the sidebar lists for this project. None while they are off. */
function useConversationHits(seated: ReadonlySet<string | null>, close: () => void) {
	const projectId = useShellStore((s) => s.activeProjectId);
	const { own, loose } = useProjectConversations(projectId);
	const { loaded, error } = useConversations();
	const then = closingFirst(close);
	const hits = [...own, ...loose]
		// One in a seat is already listed, under the seat's name.
		.filter((r) => !seated.has(r.id))
		.map(
			(r): Hit => ({
				id: `conversation:${r.id}`,
				label: conversationTitle(r),
				detail: `${engineShort(r.engine_id)} · ${STATE_WORD[r.state]}`,
				also: 'conversation session',
				mark: (
					<StateMark
						kind={
							r.state === 'needs_you'
								? 'waiting'
								: r.state === 'failed'
									? 'failed'
									: r.state === 'running' || r.state === 'starting'
										? 'working'
										: 'done'
						}
					/>
				),
				verb: 'Open',
				run: then(() => openConversation(r.id)),
				beside: then(() => openBeside({ kind: 'conversation', sessionId: r.id })),
			})
		);
	return { hits, pending: !loaded, error: hits.length === 0 ? error : null };
}

/** What the server found: names the list above doesn't have (archived, or in
 *  another project), and messages. `each`: how many of one conversation. */
function useSaidHits(
	search: ConversationSearch,
	text: string,
	listed: ReadonlySet<string>,
	seated: ReadonlySet<string | null>,
	each: number,
	close: () => void
) {
	const now = useNow(60_000);
	const projects = useShellStore((s) => s.projects);
	const projectId = useShellStore((s) => s.activeProjectId);
	const then = closingFirst(close);
	const whereOf = (r: SessionRow) => {
		const project = projects.find((p) => inProject(r, p));
		return [
			project && project.id !== projectId ? project.display_name : null,
			r.archived_at !== null ? 'archived' : null,
		];
	};
	const names = search.titles
		.filter((r) => !listed.has(`conversation:${r.id}`) && !seated.has(r.id))
		.map(
			(r): Hit => ({
				id: `conversation:${r.id}`,
				label: conversationTitle(r),
				detail: [engineShort(r.engine_id), ...whereOf(r)].filter(Boolean).join(' · '),
				mark: <StateMark kind={r.state === 'failed' ? 'failed' : 'done'} />,
				verb: 'Open',
				run: then(() => openConversation(r.id)),
				beside: then(() => openBeside({ kind: 'conversation', sessionId: r.id })),
			})
		);
	const messages = search.found.flatMap((r) =>
		r.matches.slice(0, each).map(
			(m): Hit => ({
				id: `message:${r.id}:${m.seq}`,
				label: m.line.map((p) => p.text).join(''),
				pieces: m.line,
				detail: [
					`${m.from === 'person' ? 'you' : engineShort(r.engine_id)} in ${conversationTitle(r)}`,
					formatRelativeTime(m.time, now),
					...whereOf(r),
				]
					.filter(Boolean)
					.join(' · '),
				mark: <RowIcon icon={MessageSquareText} />,
				verb: 'Open',
				run: then(() => openMessage(r.id, m.seq, text, false)),
				beside: then(() => openMessage(r.id, m.seq, text, true)),
			})
		)
	);
	return { names, messages };
}

// ─── Files ──────────────────────────────────────────────────────────────────

function useDebounced(value: string, ms: number): string {
	const [settled, setSettled] = useState(value);
	useEffect(() => {
		const t = setTimeout(() => setSettled(value), ms);
		return () => clearTimeout(t);
	}, [value, ms]);
	return settled;
}

function useFileHits(text: string, wanted: boolean, limit: number, close: () => void) {
	const root = useShellStore(
		(s) => s.projects.find((p) => p.id === s.activeProjectId)?.root_path ?? null
	);
	// The sidebar's own switches, so both find the same files.
	const showHidden = useFilesStore((s) => s.showHidden);
	const showIgnored = useFilesStore((s) => s.showIgnored);
	const settled = useDebounced(text, FILE_SEARCH_WAIT_MS);
	// Someone shown one file may not search the project it is in.
	const shared = useMemo(() => (root ? sharedArtifactEntry(root, currentShare()) : null), [root]);
	const searches = wanted && root !== null && !shared && text !== '';
	const query = useQuery({
		queryKey: queryKeys.fs.search(root ?? '', settled, showHidden, showIgnored),
		queryFn: () => fsSearch(root ?? '', settled, showHidden, showIgnored),
		// Only for the text on screen: an older answer has a different key.
		enabled: searches && settled === text,
		staleTime: 30_000,
		retry: false,
	});
	const current = searches && settled === text;
	const recents = useQuery({
		queryKey: queryKeys.recentFiles(),
		queryFn: () => listViewerRecents(200),
		enabled: wanted && text === '' && !shared,
	});

	const paths = useMemo(() => {
		if (!root) return [];
		if (shared) {
			const matches = shared.name.toLowerCase().includes(text.toLowerCase());
			return matches ? [shared.path] : [];
		}
		if (text === '') {
			return (recents.data ?? []).map((r) => r.path).filter((p) => isUnderProjectRoot(p, root));
		}
		return current && query.data ? orderFiles(query.data.matches, text) : [];
	}, [root, shared, text, recents.data, current, query.data]);
	const shown = paths.slice(0, limit);

	// The search returns folders too and doesn't say which they are. Few have
	// a dot in their name, so only names without one are worth asking about.
	const kinds = useQueries({
		queries: shown.map((path) => ({
			queryKey: queryKeys.fs.kind(path),
			queryFn: () => fsKind(path),
			enabled: text !== '' && !fileName(path).includes('.'),
			staleTime: 60_000,
			retry: false,
		})),
		combine: (rs) => rs.map((r) => r.data).join(),
	}).split(',');

	const then = closingFirst(close);
	const open = (path: string, beside: boolean) => then(() => void openPath(path, beside));
	const hits = shown.map((path, i): Hit => {
		const dir = kinds[i] === 'dir';
		return {
			id: `file:${path}`,
			label: fileName(path),
			detail: folderIn(path, root ?? '') || undefined,
			mark: <RowIcon icon={dir ? Folder : FileText} />,
			verb: dir ? 'Show in Files' : 'Open',
			phrase: true,
			run: open(path, false),
			beside: dir ? undefined : open(path, true),
		};
	});
	const failed = text === '' ? recents : query;
	return {
		root,
		hits,
		total: paths.length,
		atLeast: current && Boolean(query.data?.truncated),
		pending: searches && (!current || query.isPending),
		trouble: (
			text === ''
				? !shared && recents.isError && !recents.data
				: current && query.isError && !query.data
		)
			? {
					what: text === '' ? "Couldn't list recent files" : "Couldn't search files",
					why: errorText(failed.error),
					retry: () => void failed.refetch(),
				}
			: null,
	};
}

// ─── Artifacts ──────────────────────────────────────────────────────────────

function useArtifacts(root: string | null) {
	const query = useQuery({ ...projectArtifactsQueryOptions(root), enabled: root !== null });
	// The query keeps the last project's rows while this one's load.
	const rows = query.isPlaceholderData ? undefined : query.data?.rows;
	const items = useMemo(
		() =>
			[...(rows ?? [])]
				.sort((a, b) => b.modified_at - a.modified_at)
				.map((row) => ({ row, label: row.name || fileName(row.path), also: fileName(row.path) })),
		[rows]
	);
	return { items, query, pending: root !== null && !rows && !query.isError };
}

function artifactHit(
	{ path, kind, modified_at }: ArtifactRow,
	label: string,
	close: () => void
): Hit {
	const view = { kind: 'artifact', path } as const;
	const then = closingFirst(close);
	return {
		id: `artifact:${path}`,
		label,
		detail: [kind, formatRelativeTime(modified_at)].filter(Boolean).join(' · '),
		mark: <RowIcon icon={AppWindow} />,
		verb: 'Open',
		run: then(() => openHere(view)),
		beside: then(() => openBeside(view)),
	};
}

// ─── Settings ───────────────────────────────────────────────────────────────

const SETTINGS_PAGES = SETTINGS_SECTIONS.map((section) => ({
	id: section.id as string,
	label: section.label,
	detail: 'Settings',
	also: section.description,
	path: settingsRoute(section.id) as string,
	disabled: false,
}));

/** Pages by name, and each setting at its own control. */
function settingHits(text: string, close: () => void): Hit[] {
	const then = closingFirst(close);
	const controls = searchSettings(text).map((hit) => {
		const elsewhere = notHere(hit.only);
		return {
			id: `${hit.sectionId}:${hit.anchor}:${hit.label}`,
			label: hit.label,
			detail: [hit.sectionLabel, elsewhere].filter(Boolean).join(' · '),
			also: `${hit.help} ${hit.keywords} ${hit.sectionLabel}`,
			path: settingsHitPath(hit),
			disabled: elsewhere !== null,
		};
	});
	// A page named after its one control would be listed twice.
	const named = new Set(controls.map((c) => c.label));
	const pages = SETTINGS_PAGES.filter((p) => !named.has(p.label));
	return rank([...pages, ...controls], text).map((s) => ({
		id: `setting:${s.id}`,
		label: s.label,
		detail: s.detail,
		mark: <RowIcon icon={SlidersHorizontal} />,
		verb: 'Open',
		disabled: s.disabled,
		run: then(() => usePaneStore.getState().navigateFocused(s.path)),
		beside: s.disabled ? undefined : then(() => openBeside({ kind: 'route', path: s.path })),
	}));
}

// ─── All of it ──────────────────────────────────────────────────────────────

function actionHits(actions: PaletteActions): Hit[] {
	return actions.hits.map(({ Icon, ...a }) => ({
		...a,
		mark: <RowIcon icon={Icon} />,
		verb: a.beside ? 'Open' : 'Run',
	}));
}

export function useResults({ only, text }: SearchText, options: PaletteActionsOptions): Results {
	const { close } = options;
	const wants = (id: GroupId) =>
		only === null ||
		only === id ||
		(only === 'sessions' && (id === 'conversations' || id === 'messages'));
	const limitOf = (id: GroupId) => (only && wants(id) ? LIMIT_ALONE : LIMIT[id]);

	const session = useSessionHits(close);
	const conversations = useConversationHits(session.seated, close);
	const search = useConversationSearch(text, wants('messages'));
	const named = rank(conversations.hits, text);
	const said = useSaidHits(
		search,
		text,
		new Set(named.map((h) => h.id)),
		session.seated,
		only ? 3 : 1,
		close
	);
	const files = useFileHits(text, wants('files'), limitOf('files'), close);
	const artifacts = useArtifacts(files.root);
	const actions = usePaletteActions(options);

	const groups: Group[] = [];
	const add = (id: GroupId, title: string, hits: Hit[], total = hits.length, atLeast = false) => {
		if (wants(id) && hits.length > 0) {
			groups.push({ id, title, hits: hits.slice(0, limitOf(id)), total, atLeast });
		}
	};
	if (text === '') {
		add('sessions', only ? 'Sessions' : 'Recent sessions', only ? session.all : session.recent);
		add('conversations', only ? 'Conversations' : 'Recent conversations', conversations.hits);
		add('files', 'Recent files', files.hits, files.total);
		if (only === 'actions') add('actions', 'Actions', actionHits(actions));
	} else {
		add('sessions', 'Sessions', rank(session.all, text));
		add('conversations', 'Conversations', [...named, ...said.names]);
		add('messages', 'Messages', said.messages, said.messages.length, search.more);
		add('files', 'Files', files.hits, files.total, files.atLeast);
		const found = rank(artifacts.items, text);
		add(
			'artifacts',
			'Artifacts',
			found.slice(0, LIMIT.artifacts).map((a) => artifactHit(a.row, a.label, close)),
			found.length
		);
		add('actions', 'Actions', rank(actionHits(actions), text));
		add('settings', 'Settings', settingHits(text, close));
	}

	const { sessions } = session;
	const troubles: Trouble[] = [];
	if (sessions.seats.state === 'error') {
		troubles.push({
			group: 'sessions',
			what: "Couldn't read this project's seats, so some sessions may be missing",
			why: sessions.seats.error,
			retry: sessions.retrySeats,
		});
	}
	if (sessions.runs.state === 'failed') {
		troubles.push({
			group: 'sessions',
			what: "Couldn't check which background runs are going",
			why: sessions.runs.error,
			retry: sessions.runs.retry,
		});
	}
	if (conversations.error) {
		troubles.push({
			group: 'conversations',
			what: "Couldn't read your conversations",
			why: conversations.error,
			retry: () => void refreshConversations(),
		});
	}
	if (search.error) {
		troubles.push({
			group: 'messages',
			what: "Couldn't search your conversations",
			why: search.error,
			retry: search.retry,
		});
	}
	if (files.trouble) troubles.push({ group: 'files', ...files.trouble });
	if (text !== '' && artifacts.query.isError && !artifacts.query.data) {
		troubles.push({
			group: 'artifacts',
			what: "Couldn't list this project's artifacts",
			why: errorText(artifacts.query.error),
			retry: () => void artifacts.query.refetch(),
		});
	}
	if (actions.error && (text !== '' || only === 'actions')) {
		troubles.push({
			group: 'actions',
			what: "Couldn't read the skills' actions",
			...actions.error,
		});
	}

	const pending: GroupId[] = [];
	if (sessions.seats.state === 'loading' || sessions.runs.state === 'loading')
		pending.push('sessions');
	if (conversations.pending) pending.push('conversations');
	if (files.pending) pending.push('files');
	if (search.searching) pending.push('messages');
	if (text !== '' && artifacts.pending) pending.push('artifacts');

	return {
		groups,
		troubles: troubles.filter((t) => wants(t.group)),
		pending: pending.filter(wants),
	};
}

/** Files have nowhere to look: the project has no folder. */
export function useHasFolder(): boolean {
	return useShellStore((s) =>
		Boolean(s.projects.find((p) => p.id === s.activeProjectId)?.root_path)
	);
}
