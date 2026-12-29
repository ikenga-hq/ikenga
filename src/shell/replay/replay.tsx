// What was done in a session or a conversation: the steps with their times, and the one picked in
// full. It only reads what was kept of it, and runs nothing again.

import {
	ArrowLeft,
	Bot,
	ChevronLeft,
	ChevronRight,
	CircleCheck,
	CircleHelp,
	CircleX,
	FileText,
	Globe,
	Info,
	ListChecks,
	ListTodo,
	type LucideIcon,
	MessageSquare,
	Pencil,
	Play,
	Scissors,
	Search,
	ShieldCheck,
	ShieldX,
	SquareTerminal,
	User,
	Wrench,
} from 'lucide-react';
import {
	type KeyboardEvent,
	type ReactNode,
	type RefObject,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react';

import '@/shell/changes/changes.css';
import { Segmented } from '@/components/ui/segmented';
import { cn } from '@/components/ui/utils';
import { formatClock } from '@/lib/relative-time';
import { isUnderProjectRoot } from '@/lib/paths/project-root';
import { pathKey } from '@/lib/paths/spelling';
import { useShellStore } from '@/lib/shell/shell-store';
import type { ReplayAct, ReplayInWsl } from '@/lib/tauri-cmd';
import { Notice, SmallButton } from '@/shell/changes/bits';
import { openChanges } from '@/shell/explorer/sections/changed-files';

import { type AgentAt, forget, SUMMARY, useKept } from './kept';
import {
	AGENT,
	ASKED,
	type Filter,
	FILTERS,
	fromHere,
	isIn,
	laterChanges,
	passes,
	type Step,
	wordsOf,
} from './model';
import { placeOf } from './place';
import { logOf, recordOf, type Source } from './source';
import { type Files, StepDetail } from './step-detail';
import { isAbout, summaryOf } from './summary';
import { SummaryView } from './summary-view';
import { useFound, useReplay } from './use-replay';

const ROW = 48;

/** The other ways this pane can show it. */
export interface OtherView {
	label: string;
	go: () => void;
}

interface Shared {
	/** What the pane is called. */
	name: string;
	/** `Running` */
	state: string;
	/** Something is being done there now. */
	live: boolean;
	views: OtherView[];
	/** Absent when it can't be gone on with. */
	onResume?: () => void;
	/** Show a file beside this. */
	onOpenFile: (path: string) => void;
}

export interface ReplayProps {
	/** What Claude's own hooks said. `null`: they haven't yet. */
	sessionId: string | null;
	name: string;
	cwd: string | null;
	/** Claude is running there now. */
	live: boolean;
	/** Where in WSL its record is. `unknown`: it runs there and nobody said. */
	wsl: ReplayInWsl | 'unknown' | null;
	/** On Windows, one that began before Ikenga asked where its record is: it may be in WSL. */
	unsure: boolean;
	onTerminal: () => void;
	onResume?: () => void;
	onOpenFile: (path: string) => void;
}

/** Of a Claude session in a terminal, from the record Claude Code keeps. */
export function Replay({ sessionId, wsl, unsure, cwd, onTerminal, ...rest }: ReplayProps) {
	const { live, name } = rest;
	const shared: Shared = {
		...rest,
		state: live ? 'Running' : 'Ended',
		views: [{ label: 'Terminal', go: onTerminal }],
	};
	const source = useMemo(
		() => (sessionId && wsl !== 'unknown' ? recordOf(sessionId, wsl) : null),
		[sessionId, wsl]
	);
	if (!source) {
		const title = live ? 'Nothing yet' : 'Claude didn’t say which session this was';
		return (
			<Frame {...shared} title={name} of="">
				<Nothing title={title}>
					{live && 'The steps appear here once Claude has begun. '}
					{wsl === 'unknown'
						? 'Sessions in WSL that began before this version of Ikenga can’t be shown.'
						: !live && 'So there is no record to show.'}
				</Nothing>
			</Frame>
		);
	}
	// Another session, after `/clear` for one, begins with nothing of the last one.
	return (
		<WithAgents
			key={source.key}
			{...shared}
			source={source}
			cwd={cwd}
			engine="Claude"
			model={null}
			follow={live}
			unsure={unsure}
			inside={({ call, id }) =>
				recordOf(sessionId ?? '', wsl === 'unknown' ? null : wsl, { call, id })
			}
		/>
	);
}

export interface ConversationReplayProps {
	conversation: string;
	name: string;
	cwd: string | null;
	/** `Codex` */
	engine: string;
	/** It was started with this one. */
	model: string | null;
	state: string;
	live: boolean;
	/** More can come: also while nothing is being done. */
	follow: boolean;
	views: OtherView[];
	onOpenFile: (path: string) => void;
}

/** Of one of Ikenga's own conversations, from the log it keeps. */
export function ConversationReplay({ conversation, ...rest }: ConversationReplayProps) {
	const source = useMemo(() => logOf(conversation), [conversation]);
	return (
		<WithAgents
			key={source.key}
			{...rest}
			source={source}
			unsure={false}
			inside={(a) => logOf(conversation, a.call)}
		/>
	);
}

interface StepsProps extends Shared {
	source: Source;
	cwd: string | null;
	engine: string;
	model: string | null;
	follow: boolean;
	unsure: boolean;
	/** The agent whose steps these are, and the way back to the one that had it at work. */
	agent?: { name: string; back: () => void };
	/** One came here from an agent’s steps or went into them. */
	moved?: boolean;
	onAgent: (agent: AgentAt) => void;
}

/** The steps, or those of an agent that was at work, and of one that this one had at work. */
function WithAgents({
	inside,
	...given
}: Omit<StepsProps, 'agent' | 'moved' | 'onAgent'> & {
	/** What such an agent did. */
	inside: (agent: AgentAt) => Source;
}) {
	const [{ agents }, keep] = useKept(given.source.key);
	const moved = useRef(false);
	const go = (to: readonly AgentAt[]) => {
		moved.current = true;
		keep({ agents: to });
	};
	const leaving = (leave: () => void) => () => {
		forget(given.source.key);
		leave();
	};
	const props = {
		...given,
		moved: moved.current,
		onAgent: (a: AgentAt) => go([...agents, a]),
		...given,
		views: given.views.map((v) => ({ ...v, go: leaving(v.go) })),
		onResume: given.onResume && leaving(given.onResume),
	};
	const last = agents.at(-1);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `inside` is made anew each time, for the same session
	const source = useMemo(() => (last ? inside(last) : null), [last]);
	if (!last || !source) return <Steps key={given.source.key} {...props} />;
	return (
		<Steps
			key={source.key}
			{...props}
			source={source}
			engine={AGENT}
			model={null}
			agent={{ name: last.name, back: () => go(agents.slice(0, -1)) }}
		/>
	);
}

function Steps(props: StepsProps) {
	const { source, name, cwd, live, follow, engine } = props;
	const { wsl } = source;
	const filters = source.kind === 'log' ? [...FILTERS, ASKED] : FILTERS;
	const replay = useReplay(source, follow);
	const { steps, reading, status } = replay;
	const [kept, keep] = useKept(source.key);
	const { filter, text, file, picked, inDetail, known } = kept;
	const setInDetail = (on: boolean) => keep({ inDetail: on });
	const found = useFound(source, text, replay.read);
	const shown = useMemo(
		() =>
			steps.filter(
				(s) =>
					passes(s, filter) &&
					(found.lines === null || isIn(s, found.lines)) &&
					(file === null || isAbout(s, file.key, cwd))
			),
		[steps, filter, found.lines, file, cwd]
	);
	const list = useRef<HTMLDivElement>(null);
	const detail = useRef<HTMLDivElement>(null);
	// What had the focus is gone from sight: on opening, and in a narrow pane between the two. Not
	// when the pane is only drawn anew.
	const anew = useRef(picked !== null && !props.moved);
	const began = useRef(true);
	useEffect(() => {
		const first = began.current;
		began.current = false;
		if (first && anew.current) return;
		// In a wide pane both are in sight, and the keys are for the list.
		const wide = Boolean(list.current?.offsetParent);
		if (wide && inDetail && !first) return;
		(wide ? list.current : detail.current)?.focus({ preventScroll: true });
	}, [inDetail]);

	const starting = wsl !== null && reading !== null && replay.read === 0;
	const whole = reading === null && status === 'ok';
	// The newest one while it goes on, else what all of it came to. Once: from then on what is being
	// read stays, whatever comes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `keep` is always the same one
	useEffect(() => {
		if (whole && picked === null && steps.length > 0) {
			keep({
				...(live
					? { picked: steps[steps.length - 1]?.key ?? null }
					: { picked: SUMMARY, inDetail: true }),
				known: steps.length,
			});
		}
	}, [whole, picked, steps, live]);
	const summing = picked === SUMMARY;
	const summary = useMemo(() => (summing ? summaryOf(steps, cwd) : null), [summing, steps, cwd]);

	const projects = useShellStore((s) => s.projects);
	const active = useShellStore((s) => s.activeProject?.root_path ?? null);
	const roots = projects.flatMap((p) => (p.root_path ? [p.root_path] : []));
	// Changes shows the project that is open.
	const folder = cwd ? placeOf(cwd, { cwd, wsl: source.wsl, roots }).path : null;
	const here =
		folder !== null && active !== null && isUnderProjectRoot(pathKey(folder), pathKey(active));
	const files: Files = {
		roots,
		open: (path) => {
			// The pane can become narrow by it, and the step is what is being read.
			keep({ inDetail: true });
			props.onOpenFile(path);
		},
		later: (raw, path) => laterChanges(steps, raw, path, cwd),
	};

	const at = shown.findIndex((s) => s.key === picked);
	const step = shown[at] ?? null;
	const pick = (i: number, open = false) => {
		const to = shown[Math.max(0, Math.min(i, shown.length - 1))];
		if (!to) return;
		keep({
			picked: to.key,
			...(to.key === steps[steps.length - 1]?.key && { known: steps.length }),
			...(open && { inDetail: true }),
		});
	};
	const fresh = known !== null && whole ? steps.length - known : 0;
	const [from, to] = [steps.find((s) => s.raw.at), steps.findLast((s) => s.raw.at)];
	const days = from && to && dayOf(from) !== dayOf(to);
	const clock = (s?: Step) =>
		s?.raw.at ? [days && dayOf(s), formatClock(new Date(s.raw.at))].filter(Boolean).join(', ') : '';
	const title =
		from && !props.agent ? `${name}, ${clock(from)} to ${live ? 'now' : clock(to)}` : name;

	if (status !== 'ok') {
		return (
			// Claude goes on from the same record, so without it there is no resuming.
			<Frame
				{...props}
				of={source.key}
				title={name}
				onResume={status === 'gone' && !props.unsure ? undefined : props.onResume}
			>
				<Why live={live} source={source} unsure={props.unsure} replay={replay} />
			</Frame>
		);
	}

	return (
		<Frame {...props} of={source.key} title={title}>
			<div className="flex min-h-0 flex-1">
				<div
					className={cn(
						'w-full shrink-0 flex-col border-border bg-[var(--bg-surface)] @min-[44rem]/replay:flex @min-[44rem]/replay:w-[min(380px,45%)] @min-[44rem]/replay:border-r',
						inDetail ? 'hidden' : 'flex'
					)}
				>
					<div className="flex shrink-0 items-center gap-2 border-b border-border p-2">
						<select
							aria-label="Which steps"
							value={filter}
							onChange={(e) => keep({ filter: e.target.value as Filter })}
							className="h-[28px] rounded-[var(--radius-sm)] border border-[var(--edge)] bg-[var(--bg-raised)] px-1.5 text-[13px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
						>
							{filters.map((f) => (
								<option key={f.id} value={f.id}>
									{f.label}
								</option>
							))}
						</select>
						<input
							type="search"
							aria-label={
								source.kind === 'log' ? 'Find in this conversation' : 'Find in this session'
							}
							placeholder="Find"
							value={text}
							onChange={(e) => keep({ text: e.target.value })}
							className="h-[28px] w-full min-w-0 flex-1 rounded-[var(--radius-sm)] border border-[var(--edge)] bg-[var(--bg-sunken)] px-2 text-[13px] text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
						/>
					</div>
					{replay.error && (
						<div className="p-2">
							<Notice
								kind="danger"
								title={
									source.kind === 'log'
										? 'Couldn’t read this conversation’s log'
										: 'Couldn’t read this session’s record'
								}
								actions={<SmallButton onClick={replay.retry}>Try again</SmallButton>}
							>
								{replay.error}
							</Notice>
						</div>
					)}
					{replay.beginsLater && steps.length > 0 && (
						<p className="m-0 shrink-0 px-3 pt-2 text-xs text-muted-foreground">
							Steps before {clock(from)} weren’t saved on this computer.
						</p>
					)}
					{steps.length > 0 && (
						<button
							type="button"
							aria-pressed={summing}
							onClick={() => keep({ picked: SUMMARY, inDetail: true })}
							className={cn(
								'flex min-h-9 shrink-0 items-center gap-2.5 border-b border-border px-3 text-left text-[13px] font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
								summing ? 'bg-[var(--bg-raised)]' : 'hover:bg-[var(--bg-raised)]'
							)}
						>
							<ListChecks aria-hidden className="h-4 w-4 text-muted-foreground" />
							Summary
						</button>
					)}
					{file && (
						<p className="m-0 flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
							<span className="min-w-0 flex-1 truncate" title={fromHere(file.path, cwd)}>
								Only steps about{' '}
								<span className="font-mono text-foreground">{fromHere(file.path, cwd)}</span>
							</span>
							<SmallButton onClick={() => keep({ file: null })}>Show all</SmallButton>
						</p>
					)}
					<List
						label={source.kind === 'log' ? 'Steps of this conversation' : 'Steps of this session'}
						box={list}
						steps={shown}
						at={at}
						cwd={cwd}
						live={live}
						engine={engine}
						onPick={pick}
						empty={
							starting
								? 'Claude ran in WSL here. If WSL isn’t running, it takes a moment to start.'
								: reading !== null || found.looking
									? null
									: steps.length === 0
										? props.agent
											? source.kind === 'log'
												? 'What it did isn’t in Ikenga’s log.'
												: 'It hasn’t done anything yet.'
											: 'There is nothing in it yet.'
										: 'No step fits.'
						}
					/>
					<p
						role="status"
						className="m-0 flex min-h-9 shrink-0 items-center gap-2 border-t border-border px-3 text-xs text-muted-foreground"
					>
						{reading !== null ? (
							starting ? (
								'Starting WSL…'
							) : (
								`Reading the record, ${Math.round(reading * 100)} %`
							)
						) : found.looking ? (
							'Looking…'
						) : fresh > 0 ? (
							<SmallButton
								onClick={() => {
									keep({
										file: null,
										filter: 'all',
										text: '',
										picked: steps[steps.length - 1]?.key ?? null,
										known: steps.length,
									});
								}}
							>
								{fresh === 1 ? '1 new step' : `${fresh} new steps`}
							</SmallButton>
						) : shown.length === steps.length ? (
							`${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`
						) : (
							`${shown.length} of ${steps.length} steps`
						)}
					</p>
				</div>
				<div
					ref={detail}
					tabIndex={-1}
					className={cn(
						'min-w-0 flex-1 flex-col bg-background outline-none @min-[44rem]/replay:flex',
						inDetail ? 'flex' : 'hidden'
					)}
				>
					<div className="min-h-0 flex-1">
						{summary ? (
							<SummaryView
								summary={summary}
								source={source}
								cwd={cwd}
								live={live}
								engine={engine}
								model={replay.model ?? props.model}
								cost={replay.cost}
								ofAgent={props.agent !== undefined}
								onStep={(s) =>
									keep({ file: null, filter: 'all', text: '', picked: s.key, inDetail: true })
								}
								onFile={({ key, path }) =>
									keep({ file: { key, path }, filter: 'all', text: '', inDetail: false })
								}
								onChanges={here ? openChanges : undefined}
								onBack={() => setInDetail(false)}
							/>
						) : step ? (
							<StepDetail
								key={step.key}
								source={source}
								engine={engine}
								step={step}
								cwd={cwd}
								live={live}
								files={files}
								onAgent={props.onAgent}
								onBack={() => setInDetail(false)}
							/>
						) : (
							<p className="m-0 p-4 text-muted-foreground">
								{reading === null && steps.length > 0 && 'Pick a step to see it in full.'}
							</p>
						)}
					</div>
					{shown.length > 0 && (
						<nav
							aria-label="Steps"
							className="flex shrink-0 items-center gap-2 border-t border-border bg-[var(--bg-surface)] px-3 py-1.5"
						>
							<SmallButton disabled={at <= 0} onClick={() => pick(at - 1)}>
								<ChevronLeft aria-hidden className="h-3.5 w-3.5" />
								Previous
							</SmallButton>
							<SmallButton
								disabled={(at < 0 && !summing) || at >= shown.length - 1}
								onClick={() => pick(at + 1)}
							>
								Next
								<ChevronRight aria-hidden className="h-3.5 w-3.5" />
							</SmallButton>
							{at >= 0 && (
								<span className="ml-auto text-xs tabular-nums text-muted-foreground">
									Step {at + 1} of {shown.length}
								</span>
							)}
						</nav>
					)}
				</div>
			</div>
		</Frame>
	);
}

/** `Dec 25`, for sessions that go on over more than one. */
function dayOf({ raw }: Step): string {
	return raw.at
		? new Date(raw.at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
		: '';
}

function Frame({
	title,
	of,
	state,
	live,
	views,
	onResume,
	agent,
	children,
}: Shared & Pick<StepsProps, 'agent'> & { title: string; of: string; children: ReactNode }) {
	return (
		<section
			aria-label="Replay"
			data-replay={of}
			className="@container/replay flex h-full min-h-0 flex-col bg-background text-[13px] text-foreground"
		>
			<header className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-[var(--bg-surface)] px-3 py-1">
				<span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
					<span
						aria-hidden
						className={cn(
							'h-2 w-2 rounded-full',
							live ? 'bg-[var(--live)]' : 'bg-[var(--fg-faint)]'
						)}
					/>
					{state}
				</span>
				<h1
					className="order-last m-0 min-w-0 basis-full truncate text-[13px] font-medium @min-[34rem]/replay:order-none @min-[34rem]/replay:flex-1 @min-[34rem]/replay:basis-0"
					title={title}
				>
					{title}
				</h1>
				<Segmented
					className="ml-auto"
					ariaLabel="What this pane shows"
					items={[...views, { label: 'Replay' }].map(({ label }) => ({ id: label, label }))}
					value="Replay"
					onValueChange={(id) => views.find((v) => v.label === id)?.go()}
				/>
				{onResume && <SmallButton onClick={onResume}>Resume</SmallButton>}
			</header>
			{agent && (
				<div className="flex min-h-9 shrink-0 items-center gap-2 border-b border-border px-2 py-1">
					<SmallButton quiet onClick={agent.back} aria-label="Back to where this agent was started">
						<ArrowLeft aria-hidden className="h-4 w-4" />
						Back
					</SmallButton>
					<p className="m-0 min-w-0 truncate" title={agent.name}>
						<span className="text-muted-foreground">Another agent:</span> {agent.name}
					</p>
				</div>
			)}
			{children}
		</section>
	);
}

/** Why there are no steps. */
function Why({
	replay,
	source,
	live,
	unsure,
}: Pick<StepsProps, 'source' | 'live' | 'unsure'> & { replay: ReturnType<typeof useReplay> }) {
	const { wsl } = source;
	const again = <SmallButton onClick={replay.retry}>Try again</SmallButton>;
	const there = wsl?.distro ? `“${wsl.distro}”` : 'WSL';
	switch (replay.status) {
		case 'noAgent':
			return (
				<Nothing title="What this agent did isn’t here">
					Claude Code keeps it beside the session’s record, and there is nothing of it on this
					computer.
				</Nothing>
			);
		case 'elsewhere':
			return (
				<Nothing title="This session’s record isn’t in Claude’s own folder">
					It is a link to somewhere else, and those aren’t followed here.
				</Nothing>
			);
		case 'unusual':
			return (
				<Nothing title="This session’s record isn’t in Claude’s usual folder">
					Claude Code is set to keep its records somewhere else (CLAUDE_CONFIG_DIR), and Ikenga only
					looks in the usual one.
				</Nothing>
			);
		case 'noWsl':
			return (
				<Nothing title="WSL isn’t there any more">
					This session ran in WSL, and its record is in there.
				</Nothing>
			);
		case 'noDistro':
			return (
				<Nothing title={`${there} isn’t in WSL any more`}>
					This session ran there, and its record was in it.
				</Nothing>
			);
		case 'noFolder':
			return (
				<Nothing title="Claude’s folder isn’t there any more" action={again}>
					This session’s record was in it, in {there}.
				</Nothing>
			);
		case 'slow':
			return (
				<Nothing title="WSL didn’t answer in time" action={again}>
					This session’s record is in there.
				</Nothing>
			);
		case 'wslFailed':
			return (
				<Nothing title="WSL couldn’t be asked" action={again}>
					This session’s record is in {there}. Maybe it doesn’t start at the moment.
				</Nothing>
			);
	}
	if (source.kind === 'log') {
		return (
			<Nothing title="This conversation’s log isn’t here any more">
				It was deleted, or nothing was ever written in it. The engine may still have what was said.
			</Nothing>
		);
	}
	if (live) {
		return (
			<Nothing title="Nothing yet">The steps appear here once you have asked something.</Nothing>
		);
	}
	if (replay.keptDays === 0) {
		return (
			<Nothing title="This session’s steps aren’t saved">
				Claude Code is set to keep no records.
			</Nothing>
		);
	}
	const after = `Claude Code deletes its records after ${replay.keptDays} days.`;
	// Nobody said where it was, so this doesn't say that it's gone.
	return unsure ? (
		<Nothing title="This session’s record wasn’t found">
			{after} If Claude ran in WSL, its record is in there: sessions that began before this version
			of Ikenga can’t be found then.
		</Nothing>
	) : (
		<Nothing title="This session’s steps aren’t saved any more">
			{after} This one is gone, or it was never written.
		</Nothing>
	);
}

function Nothing({
	title,
	children,
	action,
}: {
	title: string;
	children: ReactNode;
	action?: ReactNode;
}) {
	return (
		<div
			className="flex flex-1 flex-col items-center justify-center gap-1.5 p-6 text-center"
			role="status"
		>
			<h2 className="m-0 text-sm font-semibold">{title}</h2>
			<p className="m-0 max-w-[46ch] text-muted-foreground">{children}</p>
			{action}
		</div>
	);
}

// ─── the list ────────────────────────────────────────────────────────────────

const ACTS: Record<ReplayAct, LucideIcon> = {
	read: FileText,
	edit: Pencil,
	run: SquareTerminal,
	search: Search,
	web: Globe,
	agent: Bot,
	other: Wrench,
};

function iconOf({ raw }: Step): LucideIcon {
	switch (raw.kind) {
		case 'you':
			return User;
		case 'command':
			return Play;
		case 'said':
			return raw.done ? CircleCheck : MessageSquare;
		case 'mark':
			return raw.what === 'compacted' ? Scissors : raw.what === 'task' ? Bot : CircleX;
		case 'asked':
			return raw.answer && raw.answer.outcome !== 'allowed' ? ShieldX : ShieldCheck;
		case 'question':
			return CircleHelp;
		case 'terminal':
			return SquareTerminal;
		case 'mode':
			return ShieldCheck;
		case 'notice':
			return raw.code === 'plan' ? ListTodo : Info;
		case 'ended':
			return CircleX;
		case 'other':
			return CircleHelp;
		case 'tool':
			return raw.result && !raw.result.ok ? CircleX : ACTS[raw.act];
	}
}

/** Only the rows in sight are there: a session can have ten thousand steps. */
function List({
	label,
	box,
	steps,
	at,
	cwd,
	live,
	engine,
	onPick,
	empty,
}: {
	label: string;
	box: RefObject<HTMLDivElement | null>;
	steps: Step[];
	at: number;
	cwd: string | null;
	live: boolean;
	engine: string;
	onPick: (i: number, open?: boolean) => void;
	empty: string | null;
}) {
	const id = useId();
	const [view, setView] = useState({ top: 0, height: 600 });
	const picked = steps[at]?.key;
	const onClick = (i: number) => {
		box.current?.focus({ preventScroll: true });
		onPick(i, true);
	};

	// biome-ignore lint/correctness/useExhaustiveDependencies: `box` is a ref
	useLayoutEffect(() => {
		const el = box.current;
		if (!el || typeof ResizeObserver === 'undefined') return;
		const seen = new ResizeObserver(() =>
			setView((v) => (el.clientHeight === v.height ? v : { ...v, height: el.clientHeight }))
		);
		seen.observe(el);
		return () => seen.disconnect();
	}, []);

	// The picked one is in sight when it is another: not each time a step is added.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `picked` stands for `at`; `box` is a ref
	useLayoutEffect(() => {
		const el = box.current;
		if (!el || at < 0) return;
		const y = at * ROW;
		if (y < el.scrollTop) el.scrollTop = y;
		else if (y + ROW > el.scrollTop + el.clientHeight) el.scrollTop = y + ROW - el.clientHeight;
	}, [picked]);

	const page = Math.max(1, Math.floor(view.height / ROW) - 1);
	const onKey = (e: KeyboardEvent) => {
		const to = {
			ArrowDown: at + 1,
			ArrowUp: at < 0 ? steps.length - 1 : at - 1,
			PageDown: at + page,
			PageUp: at - page,
			Home: 0,
			End: steps.length - 1,
		}[e.key];
		if (e.key === 'Enter') onPick(at, true);
		else if (to === undefined) return;
		else onPick(to);
		e.preventDefault();
	};

	const first = Math.max(0, Math.floor(view.top / ROW) - 6);
	const last = Math.min(steps.length, Math.ceil((view.top + view.height) / ROW) + 6);
	const rows = steps.slice(first, last).map((s, i) => ({ s, i: first + i }));
	/** The day, where another one begins. */
	const newDay = (i: number) => {
		const [now, before] = [steps[i], steps[i - 1]];
		return now && before && dayOf(now) !== dayOf(before) ? dayOf(now) : '';
	};
	// What a screen reader is on has to be there, wherever one has scrolled to.
	const there = at >= first && at < last;
	return (
		<div
			ref={box}
			role="listbox"
			aria-label={label}
			tabIndex={0}
			aria-activedescendant={at >= 0 ? `${id}-${at}` : undefined}
			onKeyDown={onKey}
			onScroll={(e) => {
				const top = e.currentTarget.scrollTop;
				setView((v) => ({ ...v, top }));
			}}
			className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
		>
			{steps.length === 0 && empty && <p className="m-0 p-4 text-muted-foreground">{empty}</p>}
			<div className="relative" style={{ height: steps.length * ROW }} role="presentation">
				{rows.map(({ s, i }) => (
					<Row
						key={s.key}
						id={`${id}-${i}`}
						step={s}
						i={i}
						of={steps.length}
						picked={i === at}
						cwd={cwd}
						live={live}
						engine={engine}
						day={newDay(i)}
						onPick={onClick}
					/>
				))}
				{!there && steps[at] && (
					<Row
						id={`${id}-${at}`}
						step={steps[at]}
						i={at}
						of={steps.length}
						picked
						cwd={cwd}
						live={live}
						engine={engine}
						day={newDay(at)}
						onPick={onClick}
					/>
				)}
			</div>
		</div>
	);
}

function Row({
	id,
	step,
	i,
	of,
	picked,
	cwd,
	live,
	engine,
	day,
	onPick,
}: {
	id: string;
	step: Step;
	i: number;
	of: number;
	picked: boolean;
	cwd: string | null;
	live: boolean;
	engine: string;
	day: string;
	onPick: (i: number) => void;
}) {
	const w = wordsOf(step, cwd, live, engine);
	const Icon = iconOf(step);
	const time = step.raw.at ? new Date(step.raw.at) : null;
	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/useFocusableInteractive: the list has the focus and takes the keys; a row can leave the page any time
		<div
			id={id}
			role="option"
			aria-selected={picked}
			aria-setsize={of}
			aria-posinset={i + 1}
			onMouseDown={(e) => e.preventDefault()}
			onClick={() => onPick(i)}
			data-step={step.raw.kind}
			style={{ top: i * ROW, height: ROW }}
			className={cn(
				'absolute inset-x-0 flex cursor-pointer items-center gap-2.5 px-3',
				picked ? 'bg-[var(--bg-raised)]' : 'hover:bg-[var(--bg-raised)]'
			)}
		>
			<span className="w-[4.25rem] shrink-0 text-xs tabular-nums text-muted-foreground">
				{day && <span className="block font-medium text-foreground">{day}</span>}
				{time ? formatClock(time) : ''}
			</span>
			<Icon
				aria-hidden
				strokeWidth={1.75}
				className={cn(
					'h-4 w-4 shrink-0',
					w.bad ? 'text-[var(--danger-text)]' : 'text-muted-foreground'
				)}
			/>
			<span className="min-w-0 flex-1">
				<span className="block truncate text-foreground">{w.title}</span>
				{w.sub && <span className="block truncate text-xs text-muted-foreground">{w.sub}</span>}
			</span>
			{w.added + w.removed > 0 && (
				<span className="shrink-0 text-xs tabular-nums">
					<span className="sr-only">
						{w.added} lines added, {w.removed} removed
					</span>
					<span aria-hidden className="text-[var(--live-text,var(--live))]">
						{w.added > 0 && `+${w.added}`}
					</span>{' '}
					<span aria-hidden className="text-[var(--danger-text)]">
						{w.removed > 0 && `−${w.removed}`}
					</span>
				</span>
			)}
		</div>
	);
}
