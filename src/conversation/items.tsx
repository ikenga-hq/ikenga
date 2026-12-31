// The things in a turn, one component each.

import {
	AlertTriangle,
	Archive,
	ArrowRightLeft,
	Bot,
	Brain,
	ChevronRight,
	CircleHelp,
	Cpu,
	Gauge,
	FileText,
	Globe,
	Info,
	ListTree,
	Pause,
	RefreshCw,
	Search,
	SlidersHorizontal,
	Smartphone,
	SquarePen,
	SquareTerminal,
	Terminal,
	Wallet,
	Wrench,
} from 'lucide-react';
import { type ComponentType, memo, type ReactNode, useId } from 'react';

import { serviceOf } from '@/lib/ai-accounts';
import { SPENDING_LIMIT_CODE } from '@/lib/spending';
import type { Step, Turn, TurnItem } from './contract';
import { DiffBody, diffLines } from './diff';
import { engineName } from './engine-logo';
import { FileGroup, MiddleCut, SentFiles } from './media';
import { OpenLink } from './reach';
import { ReplyText } from './reply';
import { SeeSpending } from './spending';
import { clock, duration, exactText, money, shortPath } from './text';
import { useKept, useTimeline } from './timeline-context';

type IconType = ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;

function Hung({ icon: Icon, size = 15 }: { icon: IconType; size?: number }) {
	return (
		<span className="tl-gl">
			<Icon size={size} aria-hidden />
		</span>
	);
}

/** One line that opens. Without anything inside, one line. */
function Fold({
	id,
	icon,
	title,
	detail,
	mono = false,
	result,
	bad = false,
	open: initial = false,
	small = false,
	children,
}: {
	id: string;
	icon: IconType;
	title: string;
	detail?: string | null;
	mono?: boolean;
	result?: string | null;
	bad?: boolean;
	open?: boolean;
	small?: boolean;
	children?: ReactNode;
}) {
	const { hold } = useTimeline();
	const [open, setOpen] = useKept(`open:${id}`, initial);
	const body = useId();
	const line = (
		<>
			<Hung icon={icon} size={small ? 13 : 15} />
			<span className="v">{title}</span>
			{detail && (
				<span className={mono ? 't tl-mono' : 't'} title={detail}>
					{detail}
				</span>
			)}
			{result && (
				<span className="r" data-bad={bad || undefined}>
					{result}
				</span>
			)}
		</>
	);
	if (!children) return <div className="tl-wk">{line}</div>;
	return (
		<div>
			<button
				type="button"
				className="tl-wk"
				aria-expanded={open}
				aria-controls={open ? body : undefined}
				onClick={() => {
					hold();
					setOpen(!open);
				}}
			>
				{line}
				<span className="c">
					<ChevronRight size={14} aria-hidden />
				</span>
			</button>
			{open && <div id={body}>{children}</div>}
		</div>
	);
}

// ─── steps ───────────────────────────────────────────────────────────────────

const STEP_ICONS: Record<string, IconType> = {
	read: FileText,
	search: Search,
	fetch: Globe,
	execute: SquareTerminal,
};

/** It never reported back, because the turn was stopped or died. */
const wasStopped = (s: Step) => s.state === 'failed' && s.endedAt === null;

const LONG = 40;

/** Long text, with the rest one press away. */
function Output({
	id,
	text,
	label,
	cut,
}: {
	id: string;
	text: string;
	label: string;
	cut: boolean;
}) {
	const [all, showAll] = useKept(`all:${id}`, false);
	const lines = text.split('\n');
	const long = lines.length > LONG + 5 && !all;
	return (
		<>
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: it can scroll, so the keyboard must reach it. */}
			<section className="tl-plain tl-mono" tabIndex={0} aria-label={label}>
				{long ? lines.slice(0, LONG).join('\n') : text || '(nothing)'}
			</section>
			{long && (
				<button type="button" className="tl-wk" onClick={() => showAll(true)}>
					Show {lines.length - LONG} more lines
				</button>
			)}
			{cut && <div className="tl-wk">Only the first 64 KB is kept here.</div>}
		</>
	);
}

/** `null` while it runs, and in a transcript, which has no times. */
function tookOf(s: Step): string | null {
	return s.endedAt ? duration(s.endedAt - s.startedAt) : null;
}

function stepResult(s: Step): string | null {
	if (s.state === 'running') return 'Working';
	if (wasStopped(s)) return 'Stopped';
	if (s.state === 'failed') return 'Failed';
	if (s.kind === 'read' && s.output && !s.files.length && !s.truncated) {
		const n = s.output.replace(/\n$/, '').split('\n').length;
		return n === 1 ? '1 line' : `${n} lines`;
	}
	return null;
}

const StepRow = memo(function StepRow({ step, small = false }: { step: Step; small?: boolean }) {
	const { cwd } = useTimeline();
	const failed = step.state === 'failed' && !wasStopped(step);
	const target = step.target && shortPath(step.target, cwd);
	return (
		<Fold
			id={step.id}
			icon={STEP_ICONS[step.kind] ?? Wrench}
			title={step.title}
			detail={target}
			mono
			result={stepResult(step)}
			bad={failed}
			open={failed}
			small={small}
		>
			{step.files.length ? (
				<FileGroup files={step.files} />
			) : step.output !== null ? (
				<Output
					id={step.id}
					text={step.output}
					label={`Result of ${step.title} ${target ?? ''}`}
					cut={step.truncated}
				/>
			) : null}
		</Fold>
	);
});

const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

function stepWords(steps: Step[]): string {
	const read = steps.filter((s) => s.kind === 'read').length;
	const searched = steps.filter((s) => s.kind === 'search').length;
	const other = steps.length - read - searched;
	return [
		read && `read ${read} ${read === 1 ? 'file' : 'files'}`,
		searched && `searched ${times(searched)}`,
		other && (read || searched ? `${other} other` : null),
	]
		.filter(Boolean)
		.join(', ');
}

/** From the first start to the last end; `null` while something runs. */
function spanOf(steps: Step[]): string | null {
	let end = 0;
	for (const s of steps) {
		if (s.endedAt === null) return null;
		end = Math.max(end, s.endedAt);
	}
	return end ? duration(Math.max(0, end - Math.min(...steps.map((s) => s.startedAt)))) : '';
}

const StepGroup = memo(function StepGroup({ id, steps }: { id: string; steps: Step[] }) {
	if (steps.length === 1) return <StepRow step={steps[0]} />;
	const running = steps.some((s) => s.state === 'running');
	const failed = steps.filter((s) => s.state === 'failed' && !wasStopped(s)).length;
	return (
		<Fold
			id={id}
			icon={ListTree}
			title={`${steps.length} steps`}
			detail={stepWords(steps)}
			result={failed ? `${failed} failed` : running ? 'Working' : (spanOf(steps) ?? 'Stopped')}
			bad={failed > 0}
			open={failed > 0}
		>
			<ul className="tl-steps">
				{steps.map((s) => (
					<li key={s.id}>
						<StepRow step={s} small />
					</li>
				))}
			</ul>
		</Fold>
	);
});

// ─── boxes ───────────────────────────────────────────────────────────────────

const EditCard = memo(function EditCard({ step }: { step: Step }) {
	const { cwd, openFiles } = useTimeline();
	const failed = step.state === 'failed';
	const counts = step.diffs.map(diffLines);
	const added = counts.reduce((n, d) => n + d.added, 0);
	const removed = counts.reduce((n, d) => n + d.removed, 0);
	const result =
		step.state === 'running'
			? 'Working'
			: wasStopped(step)
				? 'Stopped'
				: failed
					? 'Failed, nothing changed'
					: null;
	return (
		<div className="tl-box">
			<div className="tl-boxh">
				<SquarePen size={15} aria-hidden />
				<span>{failed ? 'Edit' : step.title}</span>
				<span className="p tl-mono" title={step.target ?? undefined}>
					<MiddleCut text={shortPath(step.target ?? '', cwd)} />
				</span>
				{counts.length > 0 && (
					<span className="n tl-mono">
						<i>
							<span className="tl-sr">{added} lines added, </span>
							<span aria-hidden>+{added}</span>
						</i>
						<i>
							<span className="tl-sr">{removed} removed</span>
							<span aria-hidden>−{removed}</span>
						</i>
					</span>
				)}
				{result && (
					<span className="r" data-bad={(failed && !wasStopped(step)) || undefined}>
						{result}
					</span>
				)}
				{step.files.length > 0 && (
					<button
						type="button"
						className="tl-btn ghost"
						onClick={() => openFiles(step.files, 0)}
						aria-label={`Open ${step.files[0].name}`}
					>
						Open
					</button>
				)}
			</div>
			{step.diffs.map((d, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: an edit's parts never move.
				<DiffBody key={i} diff={d} id={`${step.id}:${i}`} />
			))}
			{failed && step.output && (
				<div className="tl-scr">
					<pre className="tl-out">{step.output}</pre>
				</div>
			)}
		</div>
	);
});

/** Lines of output shown before "Show earlier". */
const TAIL = 12;

const CommandCard = memo(function CommandCard({ step }: { step: Step }) {
	const [all, showAll] = useKept(`all:${step.id}`, false);
	const { hold } = useTimeline();
	// Claude puts the exit code in the text, on a line of its own.
	const exit = step.state === 'failed' ? /^Exit code (\d+)\n?/.exec(step.output ?? '') : null;
	const said = step.output === '(Bash completed with no output)' ? '' : step.output;
	const text = (exit ? step.output!.slice(exit[0].length) : (said ?? '')).replace(/\s+$/, '');
	const lines = text ? text.split('\n') : [];
	const hidden = all || lines.length <= TAIL + 3 ? 0 : lines.length - TAIL;
	const took = tookOf(step);
	const running = step.state === 'running';
	const failed = step.state === 'failed' && !wasStopped(step);
	const word = running
		? 'Running'
		: wasStopped(step)
			? 'Stopped'
			: failed
				? exit
					? `Failed, exit ${exit[1]}`
					: 'Failed'
				: 'Passed';
	return (
		<div className="tl-box">
			<div className="tl-boxh">
				<SquareTerminal size={15} aria-hidden />
				<span>{running ? 'Running a command' : 'Ran a command'}</span>
				<span className="r" data-bad={failed || undefined}>
					{took && !running ? `${word}, ${took}` : word}
				</span>
			</div>
			<div className="tl-scr">
				<pre className="tl-cmd">{step.target}</pre>
			</div>
			{hidden > 0 && (
				<button
					type="button"
					className="tl-more"
					onClick={() => {
						hold();
						showAll(true);
					}}
				>
					Show {hidden} earlier {hidden === 1 ? 'line' : 'lines'}
				</button>
			)}
			{lines.length > 0 && (
				<div className="tl-scr">
					<pre className="tl-out">{lines.slice(hidden).join('\n')}</pre>
				</div>
			)}
			{step.truncated && <p className="tl-more">Only the first 64 KB of output is kept here.</p>}
		</div>
	);
});

// ─── the rest ────────────────────────────────────────────────────────────────

const NOTICE_ICONS: Record<string, IconType> = {
	model_changed: Cpu,
	effort_changed: Gauge,
	effort_refused: AlertTriangle,
	mode_changed: SlidersHorizontal,
	engine_changed: ArrowRightLeft,
	resumed: RefreshCw,
	compacted: Archive,
	rate_limit: AlertTriangle,
	spending_limit: Wallet,
	cost_not_counted: Wallet,
	ask_failed: AlertTriangle,
	from_terminal: SquareTerminal,
	terminal_opened: SquareTerminal,
	terminal_closed: SquareTerminal,
	command: Terminal,
	remote_control: Smartphone,
	remote_control_failed: AlertTriangle,
	from_remote: Smartphone,
	chrome: Globe,
	chrome_found: Globe,
	chrome_missing: AlertTriangle,
};

function unknownName(event: unknown): string {
	const e = (event ?? {}) as Record<string, unknown>;
	const name = e.engine_type ?? e.sessionUpdate ?? e.type;
	return typeof name === 'string' ? exactText(name).slice(0, 80) : '';
}

/** Everything but requests, which the timeline places itself: they need to
 *  know who is looking. */
export const Item = memo(function Item({ item }: { item: TurnItem }) {
	switch (item.type) {
		case 'text':
			return <ReplyText text={item.text} streaming={item.streaming} />;
		case 'reasoning':
			return (
				<Fold
					id={item.key}
					icon={Brain}
					title={
						item.ms === null
							? 'Thinking'
							: item.ms > 0
								? `Thought for ${duration(item.ms)}`
								: 'Thought'
					}
				>
					{item.text.trim() ? <div className="tl-plain">{item.text.trim()}</div> : null}
				</Fold>
			);
		case 'steps':
			return <StepGroup id={item.key} steps={item.steps} />;
		case 'edit':
			return <EditCard step={item.step} />;
		case 'command':
			return <CommandCard step={item.step} />;
		case 'subagent':
			return <Subagent item={item} />;
		case 'files':
			return <FileGroup files={item.files} />;
		case 'notice': {
			const Icon = NOTICE_ICONS[item.code] ?? Info;
			return (
				<div className="tl-say">
					<Hung icon={Icon} />
					<span className={item.code === 'command' ? 'tl-typed' : undefined}>{item.text}</span>
					{item.url && <OpenLink url={item.url} className="tl-btn ghost" />}
					<SeeSpending code={item.code} className="tl-btn ghost" />
				</div>
			);
		}
		case 'unknown':
			return (
				<Fold
					id={item.key}
					icon={CircleHelp}
					title="Unsupported event"
					detail={unknownName(item.event)}
					mono
				>
					<pre className="tl-plain">{exactText(JSON.stringify(item.event, null, 2))}</pre>
				</Fold>
			);
		default:
			return null;
	}
});

function Subagent({ item }: { item: Extract<TurnItem, { type: 'subagent' }> }) {
	const { step } = item;
	const failed = step.state === 'failed' && !wasStopped(step);
	const result =
		step.state === 'running'
			? 'Working'
			: wasStopped(step)
				? 'Stopped'
				: failed
					? 'Failed'
					: tookOf(step);
	return (
		<Fold
			id={item.key}
			icon={Bot}
			title="Subagent"
			detail={step.target}
			result={result}
			bad={failed}
			open={failed}
		>
			<div className="tl-steps">
				{item.items.map((i) => (
					<div className="tl-row" key={i.key}>
						<Item item={i} />
					</div>
				))}
				{step.output && (
					<div className="tl-row">
						<ReplyText text={step.output} />
					</div>
				)}
			</div>
		</Fold>
	);
}

// ─── the frame of a turn ─────────────────────────────────────────────────────

/** "from Ned's phone": which device, when we were told. */
function fromWhere(prompt: NonNullable<Turn['prompt']>): string {
	return prompt.from?.name ? `from ${exactText(prompt.from.name)}, ` : '';
}

export const Prompt = memo(function Prompt({ prompt }: { prompt: NonNullable<Turn['prompt']> }) {
	return (
		<article className="tl-prompt" data-turn tabIndex={-1} aria-label="Your message">
			<header>
				<b>You</b>
				{/* 0: a transcript, which has no times. */}
				{prompt.at > 0 && (
					<time dateTime={new Date(prompt.at).toISOString()}>
						{fromWhere(prompt)}
						{clock(prompt.at)}
					</time>
				)}
			</header>
			{prompt.text && <p>{prompt.text}</p>}
			{prompt.attachments.length > 0 && <SentFiles files={prompt.attachments} />}
		</article>
	);
});

export function SendingPrompt({ text }: { text: string }) {
	return (
		<article className="tl-prompt" aria-label="Your message, being sent">
			<header>
				<b>You</b>
				<span>Sending</span>
			</header>
			{text && <p>{text}</p>}
		</article>
	);
}

function TurnEnd({ end }: { end: NonNullable<Turn['end']> }) {
	const stopped = end.reason === 'cancelled';
	const took =
		end.durationMs === null ? '' : ` ${stopped ? 'after' : 'in'} ${duration(end.durationMs)}`;
	return (
		<div className="tl-end">
			<svg width={26} height={8} viewBox="0 0 26 8" aria-hidden="true">
				<path fill="currentColor" d="M0 0h8L4 7ZM9 0h8l-4 7ZM18 0h8l-4 7Z" />
			</svg>
			<span>
				<b>{stopped ? 'Stopped' : 'Finished'}</b>
				{took}
				{end.costUsd !== undefined && `, ${money(end.costUsd)}`}
			</span>
		</div>
	);
}

interface Failure {
	title: string;
	body: string;
	calm?: boolean;
	icon: IconType;
	action?: 'again' | 'continue';
	/** Leads to Spending, as a notice with this code does. */
	code?: string;
}

const BAD_ACCOUNT = /log ?in|sign ?in|authenticat|unauthorized|api key|\b401\b/i;

/** What went wrong and what to do, in plain words. The engine's own message
 *  is one press away. */
export function failureOf(
	end: NonNullable<Turn['end']>,
	engine: string,
	/** It runs on the shared key: a limit and a bad key are the owner's then. */
	sharedKey = false
): Failure | null {
	const name = engineName(engine);
	const raw = end.error ?? '';
	switch (end.reason) {
		case 'expired':
			return {
				title: 'Parked while waiting for you',
				body: 'Nobody answered in time, so the request was refused. Send a message to pick this up again.',
				calm: true,
				icon: Pause,
			};
		case 'interrupted':
			return {
				title: /restart|server stopped/i.test(raw)
					? `The server restarted while ${name} was working`
					: `${name} stopped unexpectedly`,
				body: 'This turn stopped partway. Files it had already changed stay changed; the rest of the conversation is safe.',
				icon: RefreshCw,
				action: 'continue',
			};
		case 'error':
			if (/access is stopped, so it can.t start/i.test(raw)) {
				return {
					title: 'All of this agent’s access is stopped',
					body: 'It can’t start anything until it is allowed again, under Settings, Access. Nothing above was lost.',
					calm: true,
					icon: Pause,
					action: 'again',
				};
			}
			if (sharedKey && /spending limit is set aside/i.test(raw)) {
				return {
					title: 'The rest of a spending limit is in use',
					body: 'It is set aside for answers that are still being written. Send the message again when they have finished.',
					calm: true,
					icon: Wallet,
					action: 'again',
					code: SPENDING_LIMIT_CODE,
				};
			}
			if (sharedKey && /reached (?:its|the|your) spending limit/i.test(raw)) {
				return {
					title: 'A spending limit stopped this',
					body: /keeping the limit/i.test(raw)
						? 'The owner is keeping the limit until next month. Nothing above was lost.'
						: 'The owner was asked, under Needs you. Once they allow more, send the message again. Nothing above was lost.',
					calm: true,
					icon: Wallet,
					action: 'again',
					code: SPENDING_LIMIT_CODE,
				};
			}
			if (/usage limit|rate.?limit|hit your limit|quota/i.test(raw)) {
				return {
					title: `${name} reached its usage limit`,
					body: 'Nothing above was lost. Send the message again once the limit resets, or continue with another engine from the menu below.',
					icon: AlertTriangle,
					action: 'again',
				};
			}
			if (
				sharedKey &&
				(BAD_ACCOUNT.test(raw) || /shared (?:claude|openai|openrouter) key/i.test(raw))
			) {
				return {
					title: 'The shared key can’t be used here now',
					body: `It may have been stopped or changed, or ${serviceOf(engine)?.name ?? 'the service'} turned it down. Ask the owner, or start a new conversation on your own ${name} sign-in. This one stays on the shared key.`,
					icon: AlertTriangle,
					action: 'again',
				};
			}
			if (BAD_ACCOUNT.test(raw)) {
				return {
					title: `${name} isn’t signed in`,
					body: `Sign in to ${name} in a terminal on the computer it runs on, then send the message again.`,
					icon: AlertTriangle,
					action: 'again',
				};
			}
			return {
				title: `${name} stopped with an error`,
				body: 'Nothing above was lost. You can send the message again.',
				icon: AlertTriangle,
				action: 'again',
			};
		default:
			return null;
	}
}

export const Ending = memo(function Ending({
	turn,
	onSend,
}: {
	turn: Turn;
	/** Given only for the newest turn, to someone who may send. */
	onSend: ((text: string, files: NonNullable<Turn['prompt']>['attachments']) => void) | null;
}) {
	const { sharedKey, engine } = useTimeline();
	const [raw, showRaw] = useKept(`raw:${turn.id}`, false);
	const end = turn.end!;
	const failure = failureOf(end, turn.engine, sharedKey && turn.engine === engine);
	if (!failure) return <TurnEnd end={end} />;
	const { prompt } = turn;
	const Icon = failure.icon;
	const again = failure.action === 'again' && onSend && prompt;
	const go = failure.action === 'continue' && onSend;
	return (
		<section className="tl-fail" data-calm={failure.calm || undefined}>
			<h3>
				<Icon size={16} aria-hidden />
				<span>{failure.title}</span>
			</h3>
			<p>{failure.body}</p>
			{raw && end.error && <pre className="tl-plain">{exactText(end.error)}</pre>}
			{(again || go || failure.code || (end.error && !failure.calm)) && (
				<div className="tl-acts">
					{again && (
						<button
							type="button"
							className="tl-btn pri"
							onClick={() => onSend(prompt.text, prompt.attachments)}
						>
							Send it again
						</button>
					)}
					{go && (
						<button
							type="button"
							className="tl-btn pri"
							onClick={() => onSend('Continue where you left off.', [])}
						>
							Continue
						</button>
					)}
					<SeeSpending code={failure.code} className="tl-btn" />
					{end.error && !failure.calm && (
						<button
							type="button"
							className="tl-btn"
							aria-expanded={raw}
							onClick={() => showRaw(!raw)}
						>
							{raw ? 'Hide the exact message' : 'Show the exact message'}
						</button>
					)}
				</div>
			)}
		</section>
	);
});
