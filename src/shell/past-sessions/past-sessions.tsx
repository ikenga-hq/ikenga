// Every past session: those Claude Code keeps a record of, whoever began them, and Ikenga's own
// conversations. One can be looked at step by step and resumed. Nothing is deleted here, and
// nothing is kept longer than it would be.

import { useQuery } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { Segmented } from '@/components/ui/segmented';
import { cn } from '@/components/ui/utils';
import { EngineLogo, engineName } from '@/conversation/engine-logo';
import { money } from '@/conversation/text';
import type { ProjectFolders } from '@/lib/paths/project-root';
import { usePaneStore } from '@/lib/panes/pane-store';
import { queryKeys } from '@/lib/query-keys';
import { formatClock } from '@/lib/relative-time';
import { useShellStore } from '@/lib/shell/shell-store';
import { type PastSession, sessionList } from '@/lib/tauri-cmd';
import { currentShare } from '@/lib/transport';
import { loadHome } from '@/lib/home';
import { AskDialog } from '@/shell/changes/ask-dialog';
import { Empty, Notice, SmallButton } from '@/shell/changes/bits';
import { openConversation, openFileBeside } from '@/shell/conversations/open';
import {
	conversationTitle,
	STATE_WORD,
	useConversationsEnabled,
} from '@/shell/conversations/store';
import { ConversationReplay, Replay } from '@/shell/replay/replay';
import { useTerminalStore } from '@/terminal/session-store';

import {
	found,
	isOver,
	type Item,
	itemOfConversation,
	itemOfRecord,
	linesOf,
	longWords,
	newestFirst,
} from './model';
import {
	isMaybeElsewhere,
	isOpen,
	maybeElsewhere,
	resumePast,
	tabsBySession,
	whyNot,
} from './resume';
import { usePlace } from './store';
import { usePast } from './use-past';

const ROW = 52;
const DAY = 32;

export function PastSessions() {
	if (currentShare()) {
		return (
			<Empty title="Past sessions aren’t shared with you">
				They are the owner’s alone, also in a project that is shared.
			</Empty>
		);
	}
	return <All />;
}

/** A person's word before two of Claude could write to one record. */
function useResume() {
	const [ask, setAsk] = useState<{ item: Item; record: PastSession } | null>(null);
	const resume = async (item: Item, record: PastSession) => {
		if (await isMaybeElsewhere(record)) setAsk({ item, record });
		else resumePast(item, record);
	};
	const dialog = (
		<AskDialog
			title={ask ? 'This session may still be open somewhere else' : null}
			act="Resume anyway"
			onCancel={() => setAsk(null)}
			onAct={() => {
				if (ask) resumePast(ask.item, ask.record);
				setAsk(null);
			}}
		>
			<p className="m-0">
				Claude wrote to it a few minutes ago, and not in a terminal of Ikenga’s. Close it there
				first: two at once would mix up what was said.
			</p>
		</AskDialog>
	);
	return { resume, dialog };
}

function All() {
	const { resume, dialog } = useResume();
	const past = usePast();
	const enabled = useConversationsEnabled();
	const conversations = useQuery({
		queryKey: queryKeys.pastConversations(),
		queryFn: async () => {
			const all = [false, true].map((archived) => sessionList({ archived, limit: 500 }));
			return (await Promise.all(all)).flat().filter(isOver);
		},
		staleTime: 0,
	});
	const home = useQuery({ queryKey: ['home'], queryFn: loadHome, staleTime: Infinity });
	const projects = useShellStore((s) => s.projects);
	const active = useShellStore((s) => s.activeProjectId);
	const scope = usePlace((s) => s.scope);
	const text = usePlace((s) => s.text);
	const key = usePlace((s) => s.key);
	const replaying = usePlace((s) => s.replaying);
	const set = usePlace((s) => s.set);

	const items = useMemo(() => {
		const folders: ProjectFolders[] = projects.map((p) => ({
			id: p.id,
			roots: p.root_path ? [p.root_path] : [],
		}));
		const at = home.data ?? null;
		return newestFirst([
			...past.rows.map((r) => itemOfRecord(r, folders, at)),
			...(conversations.data ?? []).map((c) =>
				itemOfConversation(c, conversationTitle(c), folders, at)
			),
		]);
	}, [past.rows, conversations.data, projects, home.data]);
	const here = useMemo(
		() => (scope === 'all' ? items : items.filter((i) => i.project === active)),
		[items, scope, active]
	);
	const shown = useMemo(() => found(here, text), [here, text]);
	const tabs = useTerminalStore((s) => s.tabs);
	const open = useMemo(() => tabsBySession(tabs), [tabs]);

	const picked = replaying ? items.find((i) => i.key === key) : undefined;
	if (picked) {
		const back = { label: 'Past sessions', go: () => set({ replaying: false }) };
		const onOpenFile = (path: string) => openFileBeside(usePaneStore.getState().focusedId, path);
		const { of } = picked;
		if ('conversation' in of) {
			const c = of.conversation;
			const word = c.archived_at === null ? STATE_WORD[c.state] : 'archived';
			return (
				<ConversationReplay
					conversation={c.id}
					name={picked.name}
					cwd={c.cwd}
					engine={engineName(c.engine_id)}
					model={c.model}
					state={word.charAt(0).toUpperCase() + word.slice(1)}
					live={false}
					follow={false}
					views={[back]}
					onOpenFile={onOpenFile}
				/>
			);
		}
		const { record } = of;
		return (
			<>
				<Replay
					sessionId={record.session}
					name={picked.name}
					cwd={record.folder}
					live={isOpen(open.get(record.session))}
					wsl={record.wsl}
					unsure={false}
					back={back}
					onResume={whyNot(picked, record) === null ? () => void resume(picked, record) : undefined}
					onOpenFile={onOpenFile}
				/>
				{dialog}
			</>
		);
	}

	const reading = past.reading !== null || conversations.isPending;
	return (
		<section
			aria-label="Past sessions"
			className="@container/past flex h-full min-h-0 flex-col bg-background text-[13px] text-foreground"
		>
			<header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-[var(--bg-surface)] px-3 py-1.5">
				<h1 className="sr-only">Past sessions</h1>
				<Segmented
					ariaLabel="Whose sessions"
					items={[
						{ id: 'project', label: 'This project' },
						{ id: 'all', label: 'All projects' },
					]}
					value={scope}
					onValueChange={(id) => set({ scope: id as 'project' | 'all', top: 0 })}
				/>
				<input
					type="search"
					aria-label="Find by name or folder"
					placeholder="Find by name or folder"
					value={text}
					onChange={(e) => set({ text: e.target.value, top: 0 })}
					className="h-[28px] min-w-[10rem] flex-1 rounded-[var(--radius-sm)] border border-[var(--edge)] bg-[var(--bg-sunken)] px-2 text-[13px] outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
				/>
				<p role="status" className="m-0 text-xs tabular-nums text-muted-foreground">
					{past.reading && past.reading.of > 0
						? `Reading ${past.reading.read.toLocaleString()} of ${past.reading.of.toLocaleString()}`
						: reading
							? 'Reading…'
							: shown.length === here.length
								? `${here.length.toLocaleString()} ${here.length === 1 ? 'session' : 'sessions'}`
								: `${shown.length.toLocaleString()} of ${here.length.toLocaleString()}`}
				</p>
			</header>
			{(past.error || conversations.error) && (
				<div className="p-3">
					<Notice
						kind="danger"
						title={
							past.error ? 'Couldn’t read Claude’s records' : 'Couldn’t read the conversations'
						}
						actions={
							<SmallButton
								onClick={() => {
									past.retry();
									void conversations.refetch();
								}}
							>
								Try again
							</SmallButton>
						}
					>
						{past.error}
					</Notice>
				</div>
			)}
			{shown.length > 0 ? (
				<List items={shown} open={open} mayOpen={enabled} onResume={resume} />
			) : reading ? (
				<div className="flex-1" />
			) : text.trim() ? (
				<Empty title="No session fits">Only names and folders are looked through.</Empty>
			) : scope === 'project' && items.length > 0 ? (
				<Empty
					title="None in this project yet"
					action={
						<SmallButton onClick={() => set({ scope: 'all' })}>Show all projects</SmallButton>
					}
				>
					There {items.length === 1 ? 'is 1' : `are ${items.length.toLocaleString()}`} in other
					folders.
				</Empty>
			) : (
				<Empty title="No past sessions yet">
					Once you have worked with Claude on this computer, its sessions are here.
				</Empty>
			)}
			<footer className="flex min-h-9 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
				<span>
					Claude deletes its records after {past.keptDays} {past.keptDays === 1 ? 'day' : 'days'}.
				</span>
				<Wsl {...past} />
			</footer>
			{dialog}
		</section>
	);
}

function Wsl({
	asleep,
	failed,
	looking,
	wake,
}: Pick<ReturnType<typeof usePast>, 'asleep' | 'failed' | 'looking' | 'wake'>) {
	const names = (all: readonly string[]) => all.join(', ');
	return (
		<>
			{looking !== null && <span role="status">Looking in {looking}…</span>}
			{asleep.length > 0 && (
				<span className="ml-auto flex flex-wrap items-center gap-2">
					{looking === null &&
						`${names(asleep)} ${asleep.length === 1 ? 'isn’t' : 'aren’t'} running, so there can be more.`}
					<SmallButton disabled={looking !== null} onClick={wake}>
						Look in WSL too
					</SmallButton>
				</span>
			)}
			{failed.length > 0 && looking === null && (
				<span role="alert" className="flex items-center gap-2">
					Couldn’t look in {names(failed)}.<SmallButton onClick={wake}>Try again</SmallButton>
				</span>
			)}
		</>
	);
}

function List({
	items,
	open,
	mayOpen,
	onResume,
}: {
	items: readonly Item[];
	open: ReturnType<typeof tabsBySession>;
	/** Conversations are switched on. */
	mayOpen: boolean;
	onResume: (item: Item, record: PastSession) => void;
}) {
	const tabs = useTerminalStore((s) => s.tabs);
	const now = Date.now();
	const { top, key, set } = usePlace();
	const box = useRef<HTMLDivElement>(null);
	const [height, setHeight] = useState(600);
	const lines = useMemo(() => linesOf(items, Date.now()), [items]);
	const tops = useMemo(() => {
		const all = [0];
		for (const l of lines) all.push((all.at(-1) ?? 0) + ('day' in l ? DAY : ROW));
		return all;
	}, [lines]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: where one was, once
	useLayoutEffect(() => {
		const el = box.current;
		if (!el) return;
		el.scrollTop = top;
		if (typeof ResizeObserver === 'undefined') return;
		const seen = new ResizeObserver(() => setHeight(el.clientHeight));
		seen.observe(el);
		return () => seen.disconnect();
	}, []);
	// Back from Replay the keys go on where they were.
	const [back] = useState(key);
	useEffect(() => {
		if (back) focusOn(box.current, back);
	}, [back]);

	const at = (y: number) => {
		let [lo, hi] = [0, lines.length];
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if ((tops[mid + 1] ?? 0) <= y) lo = mid + 1;
			else hi = mid;
		}
		return lo;
	};
	const first = Math.max(0, at(top) - 4);
	const last = Math.min(lines.length, at(top + height) + 5);

	const move = (n: number, to: number) => {
		const item = items[Math.max(0, Math.min(to, items.length - 1))];
		const el = box.current;
		if (!item || !el || items[n] === item) return;
		const i = lines.findIndex((l) => l.key === item.key);
		const y = tops[i] ?? 0;
		if (y < el.scrollTop + DAY) el.scrollTop = Math.max(0, y - DAY);
		else if (y + ROW > el.scrollTop + el.clientHeight) el.scrollTop = y + ROW - el.clientHeight;
		set({ top: el.scrollTop, key: item.key });
		requestAnimationFrame(() => focusOn(el, item.key));
	};
	const page = Math.max(1, Math.floor(height / ROW) - 1);

	return (
		<div
			ref={box}
			onScroll={(e) => set({ top: e.currentTarget.scrollTop })}
			className="min-h-0 flex-1 overflow-y-auto"
		>
			<ul
				aria-label="Past sessions"
				className="relative m-0 list-none p-0"
				style={{ height: tops[lines.length] }}
			>
				{lines.slice(first, last).map((l, i) => {
					const y = tops[first + i];
					if ('day' in l) {
						return (
							<li
								key={l.key}
								role="presentation"
								className="absolute inset-x-0 flex items-end px-3.5 pb-1 text-xs font-medium text-muted-foreground"
								style={{ top: y, height: DAY }}
							>
								<h2 className="m-0 text-xs font-medium">{l.day}</h2>
							</li>
						);
					}
					return (
						<Row
							key={l.key}
							item={l.item}
							n={l.n}
							of={items.length}
							y={y ?? 0}
							last={l.item.key === key}
							tab={open.get(l.item.key)}
							mayOpen={mayOpen}
							elsewhere={'record' in l.item.of && maybeElsewhere(l.item.of.record, tabs, now)}
							onResume={onResume}
							onMove={(to) =>
								move(
									l.n,
									{
										ArrowDown: l.n + 1,
										ArrowUp: l.n - 1,
										PageDown: l.n + page,
										PageUp: l.n - page,
										Home: 0,
										End: items.length - 1,
									}[to]
								)
							}
						/>
					);
				})}
			</ul>
		</div>
	);
}

const MOVES = ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'] as const;

const focusOn = (box: HTMLElement | null, key: string) =>
	box
		?.querySelector<HTMLElement>(`[data-past="${CSS.escape(key)}"]`)
		?.focus({ preventScroll: true });

function Row({
	item,
	n,
	of,
	y,
	last,
	tab,
	mayOpen,
	elsewhere,
	onResume,
	onMove,
}: {
	item: Item;
	n: number;
	of: number;
	y: number;
	/** It was looked at last. */
	last: boolean;
	tab: ReturnType<ReturnType<typeof tabsBySession>['get']>;
	mayOpen: boolean;
	/** Claude may be in it in another program. */
	elsewhere: boolean;
	onResume: (item: Item, record: PastSession) => void;
	onMove: (to: (typeof MOVES)[number]) => void;
}) {
	const set = usePlace((s) => s.set);
	const record = 'record' in item.of ? item.of.record : null;
	const conversation = 'conversation' in item.of ? item.of.conversation : null;
	const running = record !== null && isOpen(tab);
	const no = record && !running ? whyNot(item, record) : null;
	const go = () => {
		set({ key: item.key });
		if (record && running) resumePast(item, record);
		else if (record) onResume(item, record);
		else if (conversation) openConversation(conversation.id);
	};
	const act = running ? 'Go to its tab' : record ? 'Resume' : 'Open';
	const about = [
		item.folder,
		item.wsl !== null && (item.wsl ? `WSL, ${item.wsl}` : 'WSL'),
		longWords(item),
		conversation?.archived_at != null && 'archived',
		record?.there === false && 'folder is gone',
		elsewhere && 'maybe still open elsewhere',
	].filter(Boolean);
	const cost = item.cost === null ? '' : money(item.cost);
	return (
		<li
			aria-setsize={of}
			aria-posinset={n + 1}
			className={cn(
				'group absolute inset-x-0 flex items-center gap-2 border-b border-[var(--border-soft)] pr-3 focus-within:bg-[var(--bg-raised)] hover:bg-[var(--bg-raised)]',
				last && 'shadow-[inset_2px_0_0_var(--fg-faint)]'
			)}
			style={{ top: y, height: ROW }}
		>
			<button
				type="button"
				data-past={item.key}
				title={`${item.name}\n${item.folder}`}
				onClick={() => (running ? go() : set({ key: item.key, replaying: true }))}
				onKeyDown={(e) => {
					const to = MOVES.find((m) => m === e.key);
					if (!to) return;
					e.preventDefault();
					onMove(to);
				}}
				className="flex h-full min-w-0 flex-1 items-center gap-3 pl-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
			>
				<span className="flex shrink-0 text-muted-foreground">
					<EngineLogo engine={item.engine} size={14} />
				</span>
				<span className="min-w-0 flex-1">
					<span className="block truncate font-medium">{item.name}</span>
					<span className="block truncate text-xs text-muted-foreground">{about.join(' · ')}</span>
				</span>
				{running && (
					<span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
						<span aria-hidden className="h-2 w-2 rounded-full bg-[var(--live)]" />
						open now
					</span>
				)}
				<span className="hidden w-14 shrink-0 text-right text-xs tabular-nums text-muted-foreground @min-[34rem]/past:block">
					{cost === 'less than $0.01' ? '<$0.01' : cost}
				</span>
				<span className="w-16 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
					{item.ended > 0 && formatClock(new Date(item.ended))}
				</span>
			</button>
			{/* As wide on every row, so that the times are one below the other. */}
			<span className="hidden w-[7.5rem] shrink-0 justify-end @min-[34rem]/past:flex">
				{(record ? no === null : mayOpen) && (
					<SmallButton quiet onClick={go} aria-label={`${act}: ${item.name}`}>
						{act}
					</SmallButton>
				)}
			</span>
		</li>
	);
}
