// One conversation: its header, its messages and the place to write
// (docs/chat/spec.md §9). A pane on the desktop, a whole screen on a phone.

import {
	Archive,
	ArchiveRestore,
	ArrowLeft,
	Clock,
	EllipsisVertical,
	History,
	Info,
	Pencil,
	RefreshCw,
	SquareTerminal,
	Trash2,
	WifiOff,
} from 'lucide-react';
import { lazy, type ReactNode, Suspense, useEffect, useRef, useState } from 'react';

import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogTitle,
} from '@/components/ui/dialog';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { focusMarkerProps } from '@/lib/keymap/context-keys';
import { installKeyDispatcher } from '@/lib/keymap/dispatcher';
import { personOnly } from '@/lib/person-only';
import { Composer } from './composer';
import type { ConversationProps, SessionView } from './contract';
import './conversation.css';
import { mentionInDraft } from './drafts';
import { EngineLogo, engineName } from './engine-logo';
import type { SessionFile } from './files';
import { useConversationKeys } from './keys';
import { sessionStore } from './session-store';
import { ShowSpending } from './spending';
import { markOf, StateMark } from './state-mark';
import { OpenTerminalDialog, ShowTerminal, terminalOffer } from './terminal';
import { money, shortPath } from './text';
import { openRequest, Timeline, type TimelineHandle } from './timeline';
import { useSession } from './use-session';

const FileViewer = lazy(() => import('./file-viewer').then((m) => ({ default: m.FileViewer })));

const BUSY = new Set(['starting', 'running', 'needs_you']);

const titleOf = (view: SessionView) => view.session?.title || 'Untitled conversation';

function totalCost(view: SessionView): number | null {
	for (let i = view.turns.length - 1; i >= 0; i--) {
		const total = view.turns[i].end?.totalUsd;
		if (total !== undefined) return total;
	}
	return null;
}

export function Conversation(props: ConversationProps) {
	// Another conversation is another view: nothing of this one may stay.
	return <Opened key={props.sessionId} {...props} />;
}

function Opened({
	sessionId,
	touch = false,
	onBack,
	onOpenFiles,
	onShowTerminal,
	onShowSpending,
	onReplay,
	onGone,
}: ConversationProps) {
	const view = useSession(sessionId);
	const root = useRef<HTMLElement>(null);
	const timeline = useRef<TimelineHandle>(null);
	const [files, setFiles] = useState<{ files: SessionFile[]; index: number } | null>(null);
	const opener = useRef<HTMLElement | null>(null);
	const deleting = useRef(false);
	const [moving, setMoving] = useState(false);

	const { problem, session } = view;
	const gone = problem?.kind === 'gone';
	const leave = onGone ?? onBack;
	useEffect(() => {
		if (gone && deleting.current) leave?.();
	}, [gone, leave]);

	const asking = openRequest(view) !== null;
	// The header is known before the history: until that comes, say so.
	const loading = !session || (view.turns.length === 0 && view.hasEarlier);

	// Not while a file is over it: the keys are the viewer's then.
	const unlessCovered = (act: () => void) => () => {
		if (!files) act();
	};
	// The phone has no frame that would have done it.
	useEffect(() => void installKeyDispatcher(), []);
	useConversationKeys(root, {
		'conversation.stop': unlessCovered(() => {
			if (view.state && BUSY.has(view.state)) view.actions.stop();
		}),
		'conversation.go-to-request': unlessCovered(() => timeline.current?.toRequest()),
		'conversation.previous-turn': unlessCovered(() => timeline.current?.turn(-1)),
		'conversation.next-turn': unlessCovered(() => timeline.current?.turn(1)),
	});

	const openFiles = (list: SessionFile[], index: number) => {
		// The app's own viewer panes can't read an attachment.
		if (onOpenFiles && list[index]?.attachmentId === null) return onOpenFiles(list, index);
		opener.current = document.activeElement as HTMLElement | null;
		setFiles({ files: list, index });
	};
	const closeFiles = () => {
		setFiles(null);
		const back = opener.current;
		// It may have left the page meanwhile.
		requestAnimationFrame(() => {
			if (back?.isConnected) back.focus({ preventScroll: true });
			else timeline.current?.focus();
		});
	};

	let body: ReactNode;
	if (gone || problem?.kind === 'refused') {
		body = (
			<div className="tl-empty" role="status">
				<h3>{gone ? 'This conversation isn’t here' : 'This conversation can’t be opened'}</h3>
				<p>
					{problem.kind === 'refused'
						? problem.message
						: 'It was deleted, or it belongs to someone else.'}
				</p>
				{leave && (
					<button type="button" className="tl-btn" onClick={leave}>
						{touch ? 'Back to conversations' : 'Close'}
					</button>
				)}
			</div>
		);
	} else if (loading) {
		body = <Loading engine={session?.engine_id} onRetry={() => sessionStore(sessionId).retry()} />;
	} else if (!view.turns.length && !view.sending.length) {
		body = (
			<div className="tl-empty">
				<h3>No messages yet</h3>
				<p>
					{engineName(session.engine_id)} works on the server, so you can close this and come back
					to it.
				</p>
			</div>
		);
	} else {
		body = <Timeline view={view} touch={touch} onOpenFiles={openFiles} handle={timeline} />;
	}

	const conversation = (
		<section
			ref={root}
			className="tl"
			{...focusMarkerProps('conversation')}
			data-touch={touch || undefined}
			data-density={touch ? 'spacious' : undefined}
			data-asking={asking || undefined}
			aria-label={`Conversation: ${session ? titleOf(view) : 'loading'}`}
		>
			{/* Not removed while a file is over it, so it keeps its place. */}
			<div className="tl-under" inert={files !== null}>
				<Header
					view={view}
					touch={touch}
					onBack={onBack}
					onTerminal={onShowTerminal && (() => setMoving(true))}
					onReplay={onReplay}
					onDelete={() => {
						deleting.current = true;
						void view.actions.remove();
					}}
				/>
				{view.state && BUSY.has(view.state) && view.state !== 'needs_you' && !problem && (
					<div className="tl-ember" aria-hidden />
				)}
				<Strip view={view} />
				{body}
				{session && !gone && problem?.kind !== 'refused' && <Composer view={view} touch={touch} />}
			</div>
			{files && (
				<Suspense fallback={null}>
					<FileViewer
						sessionId={sessionId}
						files={files.files}
						index={files.index}
						touch={touch}
						onIndex={(index) => setFiles({ ...files, index })}
						onClose={closeFiles}
						onMention={
							view.can?.send && session
								? (file) => {
										mentionInDraft(sessionId, shortPath(file.path, session.cwd));
										setFiles(null);
										requestAnimationFrame(() =>
											root.current?.querySelector('textarea')?.focus({ preventScroll: true })
										);
									}
								: undefined
						}
					/>
				</Suspense>
			)}
			{onShowTerminal && (
				<OpenTerminalDialog
					view={view}
					open={moving}
					onClose={() => setMoving(false)}
					onOpened={onShowTerminal}
				/>
			)}
		</section>
	);
	return (
		<ShowTerminal value={onShowTerminal ?? null}>
			<ShowSpending value={onShowSpending ?? null}>{conversation}</ShowSpending>
		</ShowTerminal>
	);
}

// ─── header ──────────────────────────────────────────────────────────────────

const RUNS_ON = { shared: 'shared key', own: 'own sign-in' } as const;
/** Which Claude account it is on. Another engine that has it now uses neither. */
const runsOn = (s: { engine_id: string; account?: keyof typeof RUNS_ON | null }) =>
	s.engine_id === 'claude-code' && s.account && RUNS_ON[s.account];

function Header({
	view,
	touch,
	onBack,
	onTerminal,
	onReplay,
	onDelete,
}: {
	view: SessionView;
	touch: boolean;
	onBack?: () => void;
	/** Absent where there are no terminals. */
	onTerminal?: () => void;
	onReplay?: () => void;
	onDelete: () => void;
}) {
	const { session, state, problem } = view;
	const [renaming, setRenaming] = useState(false);
	const menu = useRef<HTMLButtonElement>(null);
	const cost = totalCost(view);
	const offer = onTerminal ? terminalOffer(view) : null;
	const folder = session?.cwd.split(/[\\/]/).filter(Boolean).at(-1);
	return (
		<header className="tl-head" data-back={onBack ? '' : undefined}>
			{onBack && (
				<button
					type="button"
					className="tl-btn ghost ico"
					onClick={onBack}
					aria-label="Back to conversations"
				>
					<ArrowLeft size={20} aria-hidden />
				</button>
			)}
			{session && <EngineLogo engine={session.engine_id} size={touch ? 20 : 18} decorative />}
			<div className="tl-ti">
				{renaming && session ? (
					<Rename
						title={session.title ?? ''}
						onDone={(title) => {
							setRenaming(false);
							if (title && title !== session.title) void view.actions.rename(title);
							requestAnimationFrame(() => menu.current?.focus());
						}}
					/>
				) : (
					<h2 title={session?.title ?? undefined}>{session ? titleOf(view) : ' '}</h2>
				)}
				<p>
					{session
						? [engineName(session.engine_id), runsOn(session), folder].filter(Boolean).join(', ')
						: ' '}
				</p>
			</div>
			{state && problem?.kind !== 'gone' && problem?.kind !== 'refused' && (
				<StateMark state={markOf(state, problem)} word />
			)}
			{cost !== null && problem?.kind !== 'gone' && (
				<span className="tl-cost" title="Cost of this conversation so far">
					{money(cost)}
				</span>
			)}
			{offer && !offer.blocked && (
				<button type="button" className="tl-btn tl-term" onClick={onTerminal}>
					<SquareTerminal size={14} aria-hidden />
					Open in terminal
				</button>
			)}
			{session && onReplay && problem?.kind !== 'gone' && (
				<button
					type="button"
					className="tl-btn tl-term"
					title="What was done, step by step"
					onClick={onReplay}
				>
					<History size={14} aria-hidden />
					Replay
				</button>
			)}
			{session && problem?.kind !== 'gone' && (
				<Menu
					trigger={menu}
					view={view}
					touch={touch}
					cost={cost}
					onRename={() => setRenaming(true)}
					offer={offer}
					onTerminal={onTerminal}
					onReplay={onReplay}
					onDelete={onDelete}
				/>
			)}
		</header>
	);
}

function Rename({ title, onDone }: { title: string; onDone: (title: string | null) => void }) {
	const over = useRef(false);
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => {
		// After the menu has given its focus back.
		const id = requestAnimationFrame(() => input.current?.select());
		return () => cancelAnimationFrame(id);
	}, []);
	const done = (value: string | null) => {
		if (over.current) return;
		over.current = true;
		onDone(value?.trim() || null);
	};
	return (
		<input
			ref={input}
			defaultValue={title}
			maxLength={200}
			aria-label="Conversation name"
			onKeyDown={(e) => {
				e.stopPropagation();
				if (e.nativeEvent.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) return;
				// Or the same press would click the button that gets the focus.
				e.preventDefault();
				done(e.key === 'Enter' ? e.currentTarget.value : null);
			}}
			onBlur={(e) => {
				if (e.currentTarget.isConnected && document.hasFocus()) done(e.currentTarget.value);
			}}
		/>
	);
}

function Menu({
	trigger,
	view,
	touch,
	cost,
	onRename,
	offer,
	onTerminal,
	onReplay,
	onDelete,
}: {
	trigger: React.RefObject<HTMLButtonElement | null>;
	view: SessionView;
	touch: boolean;
	cost: number | null;
	onRename: () => void;
	offer: ReturnType<typeof terminalOffer>;
	onTerminal?: () => void;
	onReplay?: () => void;
	onDelete: () => void;
}) {
	const [asking, setAsking] = useState(false);
	const renaming = useRef(false);
	const session = view.session!;
	const name = engineName(session.engine_id);
	const archived = session.archived_at !== null;
	const no = !view.can?.send
		? view.can?.reason === 'share_read_only'
			? 'Not available in a shared project'
			: 'This device can only read'
		: null;
	const busy = view.state && BUSY.has(view.state) ? `Available when ${name} finishes` : null;
	const away = view.state === 'in_terminal' ? 'Take it back from the terminal first' : null;
	const size = touch ? 18 : 14;
	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<button
						ref={trigger}
						type="button"
						className="tl-btn ghost ico"
						aria-label="Conversation actions"
					>
						<EllipsisVertical size={touch ? 20 : 16} aria-hidden />
					</button>
				</DropdownMenuTrigger>
				<DropdownMenuContent
					align="end"
					className="tl-pop w-64"
					data-touch={touch || undefined}
					onCloseAutoFocus={(e) => {
						// The name field takes the focus instead.
						if (renaming.current) e.preventDefault();
						renaming.current = false;
					}}
				>
					<DropdownMenuItem
						disabled={!!no}
						onSelect={() => {
							renaming.current = true;
							onRename();
						}}
					>
						<Pencil size={size} aria-hidden />
						<span>Rename{no && <small>{no}</small>}</span>
					</DropdownMenuItem>
					{cost !== null && (
						<DropdownMenuItem disabled>
							<Info size={size} aria-hidden />
							<span>
								Cost so far: {money(cost)}
								<small>For this conversation</small>
							</span>
						</DropdownMenuItem>
					)}
					{offer && (
						<DropdownMenuItem disabled={!!offer.blocked} onSelect={() => onTerminal?.()}>
							<SquareTerminal size={size} aria-hidden />
							<span>
								Open in terminal
								<small>{offer.blocked ?? `Continue in ${name}’s own screen.`}</small>
							</span>
						</DropdownMenuItem>
					)}
					{onReplay && (
						<DropdownMenuItem onSelect={onReplay}>
							<History size={size} aria-hidden />
							<span>
								Replay
								<small>What was done, step by step</small>
							</span>
						</DropdownMenuItem>
					)}
					<DropdownMenuSeparator />
					<DropdownMenuItem
						disabled={!!(no ?? away)}
						onSelect={() => void view.actions.archive(!archived)}
					>
						{archived ? (
							<ArchiveRestore size={size} aria-hidden />
						) : (
							<Archive size={size} aria-hidden />
						)}
						<span>
							{archived ? 'Bring back from the archive' : 'Archive'}
							<small>
								{no ??
									away ??
									(archived
										? 'Shows it in lists again.'
										: 'Hides it from lists. Nothing is deleted.')}
							</small>
						</span>
					</DropdownMenuItem>
					<DropdownMenuItem disabled={!!(no ?? busy ?? away)} onSelect={() => setAsking(true)}>
						<Trash2 size={size} aria-hidden />
						<span>
							Delete
							{(no ?? busy ?? away) && <small>{no ?? busy ?? away}</small>}
						</span>
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<Dialog open={asking} onOpenChange={setAsking}>
				<DialogContent
					className="tl-pop sm:max-w-md"
					data-touch={touch || undefined}
					showCloseButton={false}
				>
					<DialogTitle>Delete this conversation?</DialogTitle>
					<DialogDescription>
						“{titleOf(view)}” and the files attached to it are deleted from Ikenga for good. Files
						in the project stay, and so does the record {name} keeps itself.
					</DialogDescription>
					<DialogFooter>
						<button type="button" className="tl-btn" onClick={() => setAsking(false)}>
							Keep it
						</button>
						<button
							type="button"
							className="tl-btn bad"
							{...personOnly}
							onClick={() => {
								setAsking(false);
								onDelete();
							}}
						>
							Delete
						</button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}

// ─── states ──────────────────────────────────────────────────────────────────

function Strip({ view }: { view: SessionView }) {
	const { problem, session } = view;
	if (problem?.kind !== 'offline' && problem?.kind !== 'reconnecting') return null;
	const offline = problem.kind === 'offline';
	const name = engineName(session?.engine_id);
	return (
		<div className="tl-note" role="status">
			{offline ? <WifiOff size={16} aria-hidden /> : <RefreshCw size={16} aria-hidden />}
			<p>
				<b>{offline ? 'You’re offline.' : 'Reconnecting.'}</b>{' '}
				{session && view.state && BUSY.has(view.state)
					? `${name} keeps working on the server, and what you missed will appear here.`
					: offline
						? 'This is what was loaded before.'
						: 'What is loaded stays here.'}
			</p>
		</div>
	);
}

/** After this long, waiting needs an explanation. */
const SLOW_MS = 10_000;

function Loading({ engine, onRetry }: { engine?: string; onRetry: () => void }) {
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		const id = setTimeout(() => setSlow(true), SLOW_MS);
		return () => clearTimeout(id);
	}, []);
	return (
		<div className="tl-list">
			<div className="tl-ghosts" role="status">
				<span className="tl-sr">Loading the conversation</span>
				<i className="b" />
				<i style={{ width: '38%' }} />
				<i style={{ width: '82%' }} />
				<i style={{ width: '64%' }} />
				<i className="c" />
				<i style={{ width: '74%' }} />
				{slow && (
					<section className="tl-fail" data-calm>
						<h3>
							<Clock size={16} aria-hidden />
							<span>Still loading the conversation</span>
						</h3>
						<p>The server is slow to answer. {engineName(engine)}’s work isn’t affected.</p>
						<div className="tl-acts">
							<button type="button" className="tl-btn" onClick={onRetry}>
								Try again
							</button>
						</div>
					</section>
				)}
			</div>
		</div>
	);
}
