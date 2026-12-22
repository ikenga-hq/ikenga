// The "Needs you" panel: every request, problem and failure waiting on a
// person, across projects, answered where it can be answered.
//
// Rows come from `useNeedsYou()` only. What this file owns is the way through
// them: one selected row, arrows to move, A / D / Enter on that row, and an
// answer that was refused staying put with its reason.
//
// Two rules keep single-letter keys safe. They act only on the row that has
// focus; and when a row leaves by itself (answered in its terminal, or on a
// phone) focus goes to the list, never to the next row, so an "A" meant for
// one request can't land on another.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronLeft } from 'lucide-react';
import {
	type KeyboardEvent as ReactKeyboardEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { orderNeedsYou, useNeedsYou } from '@/lib/queries/needs-you';
import {
	groupNotificationsByDay,
	invalidateNotifications,
	notificationsListQueryOptions,
} from '@/lib/queries/notifications';
import { formatClock } from '@/lib/relative-time';
import { useShellStore } from '@/lib/shell/shell-store';
import { type NotificationRow, notificationsMarkRead } from '@/lib/tauri-cmd';
import {
	hostDecideBlock,
	notificationActionButtons,
	notificationBlockedReason,
	refreshHostDecideBlock,
} from './actions';
import { useAskerNames } from './asker';
import { NeedsYouRow, type Outcome, type RowButton, StateMark } from './needs-you-row';
import { NotificationsPopoverContent } from './popover';

/** Kinds that wait until you wave them away; the rest end by themselves. */
const DISMISSABLE = new Set<NotificationRow['kind']>(['run_failed', 'violation', 'invite']);
/** After focus moves on from an answered row, ignore A / D this long: a
 *  double press must not answer the next request unread. */
const KEY_GUARD_MS = 500;
const EARLIER_MAX = 5;
const QUIET =
	'inline-flex h-8 items-center gap-1.5 rounded-[var(--radius-sm)] px-2 text-[13px] text-muted-foreground outline-none transition-colors motion-reduce:transition-none hover:bg-[var(--bg-raised)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset';

function useNow(everyMs: number): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const t = setInterval(() => setNow(Date.now()), everyMs);
		return () => clearInterval(t);
	}, [everyMs]);
	return now;
}

function KeyHint({ keys, does }: { keys: string; does: string }) {
	return (
		<span className="flex items-center gap-1.5">
			<kbd className="rounded-[var(--radius-xs)] border border-border px-1.5 py-px font-mono text-xs text-foreground">
				{keys}
			</kbd>
			<span className="text-xs text-muted-foreground">{does}</span>
		</span>
	);
}

/** Runs that finished and updates that arrived today: news, never counted. */
function EarlierToday({ now }: { now: number }) {
	const { data } = useQuery(
		notificationsListQueryOptions({ kinds: ['run_finished', 'update'], limit: 20 })
	);
	const today = groupNotificationsByDay(data ?? [], now).today.slice(0, EARLIER_MAX);
	if (today.length === 0) return null;
	return (
		<section aria-label="Earlier today" className="border-t border-border px-4 py-3.5">
			<h3 className="pb-2 text-[13px] font-semibold text-foreground">Earlier today</h3>
			<ul className="flex flex-col gap-2">
				{today.map((row) => (
					<li key={row.id} className="flex items-center gap-2 text-[13px]">
						<StateMark kind="done" />
						<span className="min-w-0 flex-1 truncate" title={row.title}>
							{row.title}
						</span>
						<span className="shrink-0 text-xs text-muted-foreground">
							{formatClock(new Date(row.updatedAt))}
						</span>
					</li>
				))}
			</ul>
		</section>
	);
}

/** `onClose(false)` leaves focus alone: the panel closed by opening something. */
export function NeedsYouPanel({ onClose }: { onClose: (restoreFocus: boolean) => void }) {
	const qc = useQueryClient();
	const needs = useNeedsYou();
	const now = useNow(5_000);
	const projects = useShellStore((s) => s.projects);
	const [view, setView] = useState<'needs-you' | 'activity'>('needs-you');
	const [project, setProject] = useState<string>('all');
	const [selectedId, setSelectedId] = useState<number | null>(null);
	const [outcomes, setOutcomes] = useState<Record<number, Outcome>>({});
	/** Rows whose answer was refused: kept here so the reason outlives them. */
	const [refused, setRefused] = useState<Record<number, NotificationRow>>({});
	const [block, setBlock] = useState<string | null>(() => hostDecideBlock());
	const rowRefs = useRef(new Map<number, HTMLLIElement>());
	const listRef = useRef<HTMLElement | null>(null);
	/** Where the row we just answered sat: focus continues from there. */
	const advanceFrom = useRef<number | null>(null);
	const focusedRow = useRef<number | null>(null);
	const guardUntil = useRef(0);

	// Where requests are answered can change while the app runs (§5.1).
	useEffect(() => {
		let live = true;
		void refreshHostDecideBlock().then((b) => {
			if (live) setBlock(b);
		});
		return () => {
			live = false;
		};
	}, []);

	const inList = useMemo(() => new Set(needs.rows.map((r) => r.id)), [needs.rows]);
	const all = useMemo(
		() =>
			orderNeedsYou([...needs.rows, ...Object.values(refused).filter((r) => !inList.has(r.id))]),
		[needs.rows, refused, inList]
	);
	const rows = useMemo(
		() => (project === 'all' ? all : all.filter((r) => r.projectId === project)),
		[all, project]
	);
	const nameOf = useAskerNames(rows);
	const projectName = useCallback(
		(id: string | null | undefined) => projects.find((p) => p.id === id)?.display_name ?? null,
		[projects]
	);
	const projectIds = useMemo(
		() => [...new Set(all.map((r) => r.projectId).filter((id): id is string => !!id))],
		[all]
	);
	const hidden = all.length - rows.length;

	const focusRow = useCallback((id: number) => {
		setSelectedId(id);
		rowRefs.current.get(id)?.focus();
	}, []);

	// First rows to arrive: start on the first one. Once only.
	const started = useRef(false);
	useEffect(() => {
		if (started.current || view !== 'needs-you' || !rows[0]) return;
		started.current = true;
		focusRow(rows[0].id);
	}, [rows, view, focusRow]);

	// A focused row that left takes the browser's focus with it.
	useLayoutEffect(() => {
		const id = focusedRow.current;
		if (id == null || rows.some((r) => r.id === id)) return;
		focusedRow.current = null;
		const from = advanceFrom.current;
		advanceFrom.current = null;
		const next = from == null ? undefined : (rows[from] ?? rows[rows.length - 1]);
		if (next) {
			guardUntil.current = Date.now() + KEY_GUARD_MS;
			focusRow(next.id);
		} else {
			setSelectedId(null);
			listRef.current?.focus();
		}
	}, [rows, focusRow]);

	function buttonsFor(row: NotificationRow): RowButton[] {
		if (!inList.has(row.id)) return [{ id: 'dismiss', label: 'Close', variant: 'ghost' }];
		const buttons: RowButton[] = notificationActionButtons(row, now, block);
		return DISMISSABLE.has(row.kind)
			? [...buttons, { id: 'dismiss', label: 'Dismiss', variant: 'ghost' }]
			: buttons;
	}

	function forget(id: number) {
		setRefused(({ [id]: _row, ...rest }) => rest);
		setOutcomes(({ [id]: _outcome, ...rest }) => rest);
	}

	async function act(row: NotificationRow, id: RowButton['id']) {
		if (outcomes[row.id]?.state === 'sending' || outcomes[row.id]?.state === 'done') return;
		if (id === 'dismiss' && !inList.has(row.id)) {
			advanceFrom.current = rows.indexOf(row);
			forget(row.id);
			return;
		}
		const button = notificationActionButtons(row, Date.now(), block).find((b) => b.id === id);
		if (id === 'open' || id === 'fix') {
			if (!button) return;
			onClose(false);
			void button.run();
			return;
		}
		if (id !== 'dismiss' && !button) return;
		// The pressed button is about to be replaced by words: hold the row.
		focusRow(row.id);
		setOutcomes((o) => ({ ...o, [row.id]: { state: 'sending', decision: id } }));
		let refusal: string | null;
		try {
			if (id === 'dismiss') {
				await notificationsMarkRead([row.id]);
				refusal = null;
			} else {
				refusal = (await button?.run()) ?? null;
			}
		} catch (e) {
			refusal = e instanceof Error ? e.message : String(e);
		}
		if (refusal == null) {
			if (focusedRow.current === row.id) advanceFrom.current = rows.indexOf(row);
			setOutcomes((o) => ({ ...o, [row.id]: { state: 'done', decision: id } }));
		} else {
			setRefused((r) => ({ ...r, [row.id]: row }));
			setOutcomes((o) => ({ ...o, [row.id]: { state: 'refused', message: refusal } }));
		}
		await invalidateNotifications(qc);
	}

	function onKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
		if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
		const target = e.target as HTMLElement;
		const onRow = target.closest<HTMLElement>('[data-needs-you-row]');
		const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
		if (step || e.key === 'Home' || e.key === 'End') {
			// A long request scrolls with the same keys while its box has focus.
			if (rows.length === 0 || target.hasAttribute('data-request-scroll')) return;
			e.preventDefault();
			const at = onRow ? rows.findIndex((r) => r.id === Number(onRow.dataset.needsYouRow)) : -1;
			const last = rows.length - 1;
			const to =
				e.key === 'Home'
					? 0
					: e.key === 'End'
						? last
						: at < 0
							? 0
							: Math.max(0, Math.min(last, at + step!));
			focusRow(rows[to]!.id);
			return;
		}
		const row = onRow ? rows.find((r) => r.id === Number(onRow.dataset.needsYouRow)) : undefined;
		if (!row || e.repeat) return;
		const key = e.key.toLowerCase();
		if (key === 'a' || key === 'd') {
			e.preventDefault();
			if (Date.now() < guardUntil.current) return;
			const id = key === 'a' ? 'allow' : 'deny';
			if (buttonsFor(row).some((b) => b.id === id)) void act(row, id);
		} else if (e.key === 'Enter' && target === onRow) {
			e.preventDefault();
			if (buttonsFor(row).some((b) => b.id === 'open')) void act(row, 'open');
		}
	}

	if (view === 'activity') {
		return (
			<div>
				<div className="border-b border-border-soft px-2 py-1.5">
					{/* biome-ignore lint/a11y/noAutofocus: the button that had focus is gone */}
					<button type="button" autoFocus onClick={() => setView('needs-you')} className={QUIET}>
						<ChevronLeft aria-hidden className="h-3.5 w-3.5" />
						Needs you
					</button>
				</div>
				<NotificationsPopoverContent onClose={() => onClose(false)} />
			</div>
		);
	}

	const tabStop = rows.some((r) => r.id === selectedId) ? selectedId : (rows[0]?.id ?? null);
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: keys for the rows inside, which are focusable
		<div
			data-testid="needs-you-panel"
			onKeyDown={onKeyDown}
			className="flex max-h-[calc(100vh-72px)] flex-col"
		>
			<header className="flex h-12 flex-none items-center gap-2 pl-4 pr-2">
				<h2 id="needs-you-title" className="flex-1 text-[15px] font-semibold text-foreground">
					Needs you
				</h2>
				{(projectIds.length > 0 || project !== 'all') && (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<button type="button" className={QUIET} data-testid="needs-you-filter">
								<span className="max-w-[14rem] truncate">
									{project === 'all' ? 'All projects' : (projectName(project) ?? 'One project')}
								</span>
								<ChevronDown aria-hidden className="h-3.5 w-3.5" />
							</button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="min-w-48">
							<DropdownMenuRadioGroup value={project} onValueChange={setProject}>
								<DropdownMenuRadioItem value="all">All projects</DropdownMenuRadioItem>
								{projectIds.map((id) => (
									<DropdownMenuRadioItem key={id} value={id}>
										{projectName(id) ?? id}
									</DropdownMenuRadioItem>
								))}
							</DropdownMenuRadioGroup>
						</DropdownMenuContent>
					</DropdownMenu>
				)}
			</header>

			<section
				ref={listRef}
				tabIndex={-1}
				aria-labelledby="needs-you-title"
				className="min-h-0 flex-1 overflow-y-auto outline-none"
			>
				{needs.state === 'failed' && (
					<div role="alert" className="border-t border-border-soft px-4 py-3.5 text-[13px]">
						<p className="text-foreground">
							{needs.count > 0
								? "Couldn't refresh this list. What you see may be out of date."
								: "Couldn't read what needs you."}
						</p>
						{needs.error && (
							<p className="pt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
								{needs.error}
							</p>
						)}
						<button type="button" onClick={needs.refetch} className={`${QUIET} -ml-2 mt-1`}>
							Try again
						</button>
					</div>
				)}
				{needs.state === 'loading' && (
					<div role="status" className="flex flex-col gap-3 border-t border-border-soft px-4 py-4">
						<span className="sr-only">Reading what needs you…</span>
						{[72, 88, 56].map((w) => (
							<span
								key={w}
								aria-hidden
								className="h-3 animate-pulse rounded bg-[var(--bg-raised)] motion-reduce:animate-none"
								style={{ width: `${w}%` }}
							/>
						))}
					</div>
				)}
				{needs.state === 'ready' && all.length === 0 && (
					<p className="border-t border-border-soft px-4 py-6 text-center text-[13px] text-muted-foreground">
						Nothing is waiting on you.
					</p>
				)}
				{rows.length > 0 && (
					<ul aria-labelledby="needs-you-title">
						{rows.map((row) => (
							<NeedsYouRow
								key={row.id}
								row={row}
								who={nameOf(row)}
								projectName={project === 'all' ? projectName(row.projectId) : null}
								selected={row.id === selectedId}
								tabIndex={row.id === tabStop ? 0 : -1}
								now={now}
								buttons={buttonsFor(row)}
								blocked={notificationBlockedReason(row, now, block)}
								outcome={outcomes[row.id]}
								over={!inList.has(row.id)}
								onAct={(id) => void act(row, id)}
								onFocus={() => {
									focusedRow.current = row.id;
									setSelectedId(row.id);
								}}
								rowRef={(el) => {
									if (el) rowRefs.current.set(row.id, el);
									else rowRefs.current.delete(row.id);
								}}
							/>
						))}
					</ul>
				)}
				{hidden > 0 && (
					<div className="border-t border-border-soft px-2 py-1.5">
						<button type="button" onClick={() => setProject('all')} className={QUIET}>
							{hidden} more outside this project
						</button>
					</div>
				)}
				<EarlierToday now={now} />
			</section>

			<footer className="flex flex-none items-center gap-3 border-t border-border py-2 pl-4 pr-2">
				{rows.length > 0 && (
					<>
						<KeyHint keys="↑ ↓" does="Move" />
						<KeyHint keys="A" does="Allow" />
						<KeyHint keys="D" does="Deny" />
						<KeyHint keys="↵" does="Open" />
					</>
				)}
				<span className="flex-1" />
				<button type="button" onClick={() => setView('activity')} className={QUIET}>
					All activity
				</button>
			</footer>
		</div>
	);
}
