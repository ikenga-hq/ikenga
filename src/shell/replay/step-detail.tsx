// One step in full. All of it is somebody's text, and is shown as that: nothing in it is drawn,
// opened or fetched.

import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';

import { diffLines } from '@/conversation/diff';
import { exactText } from '@/conversation/text';
import { queryKeys } from '@/lib/query-keys';
import { formatClock } from '@/lib/relative-time';
import { type ChangeRow, type ReplayDetail, type ReplayText } from '@/lib/tauri-cmd';
import { Lines, Notice, SmallButton } from '@/shell/changes/bits';
import { errorText } from '@/shell/settings/section';
import { stripAnsi } from '@/terminal/pty-output-buffer';

import type { AgentAt } from './kept';
import {
	AGENT,
	agentOf,
	type Answer,
	type Asked,
	fromHere,
	lastOf,
	printed,
	type Raw,
	type Step,
	secondsOf,
	timeWords,
	unasked,
	whoWords,
	whyNot,
	wordsOf,
} from './model';
import { CompareNow } from './compare-now';
import { placeOf } from './place';
import type { Source, StepAt } from './source';

/** What a step is shown with. */
interface About {
	source: Source;
	cwd: string | null;
	live: boolean;
	/** `Claude` */
	engine: string;
	files: Files;
	onAgent: (agent: AgentAt) => void;
}

/** What can be done with a file that a step names. */
export interface Files {
	/** The folders of the person's projects. */
	roots: readonly string[];
	open: (path: string) => void;
	/** How many steps after `raw` changed `path` too. */
	later: (raw: Raw, path: string) => number;
}

export function StepDetail({
	step,
	onBack,
	...about
}: About & {
	step: Step;
	onBack: () => void;
}) {
	const words = wordsOf(step, about.cwd, about.live, about.engine);
	const all = step.reads ?? [step.raw];
	const at = step.raw.at && new Date(step.raw.at);
	return (
		<section className="flex h-full min-h-0 flex-col" aria-label="The step you picked">
			<header className="flex min-h-9 shrink-0 items-center gap-2.5 border-b border-border bg-[var(--bg-surface)] py-1.5 pl-3.5 pr-2">
				<SmallButton
					quiet
					onClick={onBack}
					aria-label="Back to the steps"
					className="-ml-2 px-1.5 @min-[44rem]/replay:hidden"
				>
					<ArrowLeft aria-hidden className="h-4 w-4" />
				</SmallButton>
				<h2 className="m-0 line-clamp-2 min-w-0 flex-1 text-[13px] font-semibold text-foreground [overflow-wrap:anywhere]">
					{words.title}
				</h2>
				{at && (
					<time
						dateTime={step.raw.at ?? undefined}
						title={at.toLocaleString()}
						className="shrink-0 text-xs tabular-nums"
					>
						{formatClock(at)}
					</time>
				)}
			</header>
			<div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3.5" data-replay-detail>
				{all.map((raw) => (
					<Part key={`${raw.off}:${raw.part}`} raw={raw} many={all.length > 1} {...about} />
				))}
			</div>
		</section>
	);
}

/** What of a step the record has, and how it went. */
function Part({ raw, many, ...about }: About & { raw: Raw; many: boolean }) {
	const { source, cwd } = about;
	const [open, setOpen] = useState(!many);
	// A request shows what it is about: the call that somebody had to allow.
	const of = raw.kind === 'asked' ? raw.tool : raw;
	const at: StepAt | null = of && { off: of.off, part: of.part, result: lastOf(of) };
	const plain = ['mark', 'other', 'mode', 'terminal'].includes(raw.kind);
	const detail = useQuery({
		queryKey: queryKeys.replay.step(source.key, at?.off ?? -1, at?.part ?? 0, at?.result ?? null),
		queryFn: () => (at ? source.step(at) : null),
		enabled: open && !plain && at !== null,
		// A line of a record is never written again.
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: 60_000,
		retry: false,
	});
	if (raw.kind === 'terminal') return <InTerminal raw={raw} live={about.live} />;
	if (raw.kind === 'asked' && !at) return <Request raw={raw} live={about.live} />;
	if (plain) {
		const { sub } = wordsOf({ key: '', raw, reads: null }, cwd);
		return <p className="m-0 text-muted-foreground">{sub || 'There is nothing more about it.'}</p>;
	}
	const body = detail.error ? (
		<Notice
			kind="danger"
			title="Couldn’t read this step"
			actions={<SmallButton onClick={() => void detail.refetch()}>Try again</SmallButton>}
		>
			{errorText(detail.error)}
		</Notice>
	) : !detail.data || !at ? (
		<p role="status" className="m-0 text-muted-foreground">
			Reading…
		</p>
	) : (
		<Shown at={at} raw={raw} d={detail.data} many={many} {...about} />
	);
	if (!many) return <div className="flex flex-col gap-3">{body}</div>;
	return (
		<details
			open={open}
			onToggle={(e) => setOpen(e.currentTarget.open)}
			className="rounded-[var(--radius-md)] border border-border"
		>
			<summary className="cursor-pointer px-3 py-2 font-mono text-xs text-foreground [overflow-wrap:anywhere]">
				{raw.kind === 'tool' ? fromHere(raw.target, cwd) : ''}
			</summary>
			{open && <div className="flex flex-col gap-3 border-t border-border p-3">{body}</div>}
		</details>
	);
}

function Shown({
	at,
	raw,
	d,
	many,
	source,
	cwd,
	live,
	engine,
	files,
	onAgent,
}: About & { at: StepAt; raw: Raw; d: ReplayDetail; many: boolean }) {
	const more = (from: number, of: 'text' | 'output') => source.step(at, from).then((r) => r[of]);
	const log = source.kind === 'log';
	if (raw.kind === 'asked') {
		return (
			<>
				<Request raw={raw} live={live} />
				{d.text.all > 0 && <Block label="The command" mono exact text={d.text} />}
				{d.files.map((f, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: a step never changes
					<Changed key={i} file={f} cwd={cwd} named />
				))}
				{d.input.all > 0 && <Block label="What it was about" mono exact text={d.input} />}
			</>
		);
	}
	if (raw.kind === 'question') {
		return (
			<>
				<Block label="What it asked" text={d.text} />
				{d.output.all > 0 && <Block label="The answer" text={d.output} />}
				<Answered answer={raw.answer} live={live} />
			</>
		);
	}
	const label = {
		you: engine === AGENT ? 'What it was told' : 'What you wrote',
		said: `What ${engine} said`,
		tool: 'The command',
		ended: 'Why',
	}[raw.kind as string];
	const tool = raw.kind === 'tool' ? raw : null;
	const run = tool?.act === 'run';
	const took = secondsOf(raw);
	const { result } = raw;
	const request = tool && typeof tool.asked === 'object' ? tool.asked : null;
	const refused = Boolean(request?.answer && request.answer.outcome !== 'allowed');
	const waits = request !== null && !request.answer && !result;
	// The output of a command that failed begins with what the notice says already.
	const exit = result?.exit == null || result.ok ? '' : `Exit code ${result.exit}`;
	const agent = agentOf(raw);
	const did = result?.ok === true;
	const acts = (path: string) => (
		<FileActs
			key={path}
			named={path}
			{...{ source, cwd, files, at, raw }}
			compares={tool?.act === 'edit' && did}
		/>
	);
	const empty = d.output.all + d.errors.all + d.files.length + d.pictures === 0;
	return (
		<>
			{agent && (
				<div>
					<SmallButton onClick={() => onAgent(agent)}>What it did, step by step</SmallButton>
				</div>
			)}
			{tool && !many && tool.act !== 'run' && /[\\/]/.test(tool.target) && (
				<p className="m-0 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
					{fromHere(tool.target, cwd)}
				</p>
			)}
			{d.text.all > 0 && (
				<Block
					label={label ?? ''}
					mono={run}
					exact={run}
					text={d.text}
					more={(from) => more(from, 'text')}
				/>
			)}
			{raw.kind === 'notice' && d.text.all === 0 && <Quiet>There is nothing more about it.</Quiet>}
			{raw.kind === 'ended' && d.text.all === 0 && <Quiet>The log doesn’t say why.</Quiet>}
			{d.sent && d.sent.length > 0 && (
				<Quiet>
					Sent along: {d.sent.join(', ')}. {d.sent.length === 1 ? 'It isn’t' : 'They aren’t'} shown
					here.
				</Quiet>
			)}
			{raw.kind === 'you' && raw.by && <Quiet>{whoWords(raw.by)}.</Quiet>}
			{result?.denied && <Notice kind="warn" title="This wasn’t allowed, so it didn’t happen" />}
			{result && !result.ok && !result.denied && (
				<Notice
					kind="danger"
					title={result.exit === null ? 'It failed' : `It failed with exit code ${result.exit}`}
				/>
			)}
			{refused && !result && (
				<Notice kind="warn" title="This wasn’t allowed, so it didn’t happen" />
			)}
			{waits && (
				<Quiet>{live ? 'It waits to be allowed.' : 'Nobody’s answer is in the log.'}</Quiet>
			)}
			{tool && !result && !(refused || waits) && (
				<p role="status" className="m-0 text-muted-foreground">
					{live ? 'Still running.' : `What came of it isn’t in the ${log ? 'log' : 'record'}.`}
				</p>
			)}
			{d.files.map((f, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: a step never changes
				<div key={i} className="flex flex-col gap-2">
					<Changed file={f} cwd={cwd} named={tool?.act !== 'edit' || d.files.length > 1} />
					{did && acts(f.path)}
				</div>
			))}
			{tool && ['read', 'edit'].includes(tool.act) && did && d.files.length === 0 && (
				<>{tool.target && acts(tool.target)}</>
			)}
			{d.moreFiles > 0 && (
				<p className="m-0 text-muted-foreground">
					It changed {d.moreFiles} more {d.moreFiles === 1 ? 'file' : 'files'} that the record
					doesn’t show.
				</p>
			)}
			{d.input.all > 0 && <Block label="What it was given" mono text={d.input} />}
			{d.output.all > 0 && d.output.text.trim() !== exit && (
				<Block
					label={
						tool?.act === 'read'
							? d.firstLine && d.firstLine > 1
								? `What it read, from line ${d.firstLine}`
								: 'What it read'
							: 'What came back'
					}
					mono
					text={d.output}
					without={exit ? `${exit}\n` : undefined}
					more={(from) => more(from, 'output')}
				/>
			)}
			{d.cut && <Quiet>There was more of it. Ikenga only kept the beginning.</Quiet>}
			{d.errors.all > 0 && <Block label="Errors and warnings" mono text={d.errors} />}
			{d.pictures > 0 && (
				<p className="m-0 text-muted-foreground">
					{d.pictures === 1 ? 'A picture belongs' : `${d.pictures} pictures belong`} to it. Pictures
					aren’t shown here.
				</p>
			)}
			{result?.ok && run && empty && (
				<p className="m-0 text-muted-foreground">It printed nothing.</p>
			)}
			{unasked(raw) && <Quiet>{unasked(raw)}</Quiet>}
			{result && run && took !== null && took >= 1 && (
				<p className="m-0 text-xs text-muted-foreground">It took {timeWords(took)}.</p>
			)}
		</>
	);
}

function FileActs({
	named,
	source,
	cwd,
	files,
	at,
	raw,
	compares,
}: Pick<About, 'source' | 'cwd' | 'files'> & {
	named: string;
	at: StepAt;
	raw: Raw;
	compares: boolean;
}) {
	const [comparing, setComparing] = useState(false);
	const place = placeOf(named, { cwd, wsl: source.wsl, roots: files.roots });
	if (place.path === null) return <Quiet>It can’t be opened from here. {place.why}</Quiet>;
	const { path, inWsl } = place;
	return (
		<>
			<div className="flex flex-wrap gap-2">
				<SmallButton onClick={() => files.open(path)}>Open the file</SmallButton>
				{compares && (
					<SmallButton aria-expanded={comparing} onClick={() => setComparing(!comparing)}>
						Compare with now
					</SmallButton>
				)}
			</div>
			{comparing && (
				<CompareNow {...{ source, at, named, path, inWsl, cwd }} later={files.later(raw, named)} />
			)}
		</>
	);
}

/** Who was asked, and what they said. */
function Request({ raw, live }: { raw: Asked; live: boolean }) {
	return (
		<>
			<Answered answer={raw.answer} live={live} />
			{raw.tool?.parent && <Quiet>Another agent, which it had at work, wanted to do this.</Quiet>}
			{!raw.tool && <Quiet>What it was about isn’t in the log.</Quiet>}
		</>
	);
}

function Answered({ answer, live }: { answer?: Answer; live: boolean }) {
	if (!answer) return <Quiet>{live ? 'Waiting for an answer.' : 'No answer is in the log.'}</Quiet>;
	const at = answer.at ? `, at ${formatClock(new Date(answer.at))}` : '';
	const { outcome, by } = answer;
	if (outcome === 'allowed') {
		return <Notice kind="plain" title={`Allowed once${at}`}>{`${whoWords(by)}.`}</Notice>;
	}
	if (outcome === 'denied') {
		return <Notice kind="warn" title={`Refused${at}`}>{`${whoWords(by)}.`}</Notice>;
	}
	if (outcome === 'answered') return <Quiet>{`Answered${at}. ${whoWords(by)}.`}</Quiet>;
	const why = whyNot(outcome);
	return (
		<Notice kind="warn" title={`Not answered${at}`}>
			{`${why[0]?.toUpperCase()}${why.slice(1)}.`}
		</Notice>
	);
}

function InTerminal({ raw, live }: { raw: Raw & { kind: 'terminal' }; live: boolean }) {
	const clock = (at?: string | null) => (at ? formatClock(new Date(at)) : '?');
	const end = raw.back
		? `to ${clock(raw.back.at)}`
		: live
			? 'until now'
			: '. When it came back isn’t in the log';
	const how = {
		exited: 'It was ended there.',
		ended: 'It was brought back from here.',
		lost: 'Ikenga stopped meanwhile, and the terminal with it.',
	}[raw.back?.reason ?? ''];
	return (
		<>
			<p className="m-0">
				It was in a terminal from {clock(raw.at)}
				{end.startsWith('.') ? end : ` ${end}`}.
			</p>
			<Quiet>What was said and done there isn’t in Ikenga’s log. {how}</Quiet>
			{raw.by && <Quiet>{`Who moved it there: ${whoWords(raw.by)}.`}</Quiet>}
		</>
	);
}

/** A text as it is: no colours, no links, no pictures. */
function Block({
	label,
	text,
	mono = false,
	exact = false,
	without,
	more,
}: {
	label: string;
	text: ReplayText;
	mono?: boolean;
	/** What ran or would have: every hidden sign in it is written out. */
	exact?: boolean;
	/** Left out where it is the beginning. */
	without?: string;
	more?: (from: number) => Promise<ReplayText>;
}) {
	const [rest, setRest] = useState<ReplayText[]>([]);
	const [state, setState] = useState<'' | 'reading' | 'failed'>('');
	const whole = useMemo(() => [text, ...rest].map((t) => t.text).join(''), [text, rest]);
	const shown = useMemo(() => {
		const all = exact ? exactText(whole) : mono ? printed(whole, stripAnsi) : whole;
		return without && all.startsWith(without) ? all.slice(without.length) : all;
	}, [mono, exact, whole, without]);
	const last = rest[rest.length - 1] ?? text;
	const next = last.from + [...last.text].length;
	const left = text.all - next;
	const go = async () => {
		if (!more || state === 'reading') return;
		setState('reading');
		try {
			const piece = await more(next);
			setRest((r) => [...r, piece]);
			setState('');
		} catch {
			setState('failed');
		}
	};
	return (
		<div>
			<h3 className="m-0 mb-1 text-xs font-medium text-muted-foreground">{label}</h3>
			<pre
				dir="auto"
				className={
					mono
						? 'm-0 whitespace-pre-wrap rounded-[var(--radius-md)] bg-[var(--bg-sunken)] px-3 py-2 font-mono text-xs leading-relaxed text-foreground [font-variant-ligatures:none] [overflow-wrap:anywhere]'
						: 'm-0 whitespace-pre-wrap font-sans text-[13px] leading-relaxed text-foreground [overflow-wrap:anywhere]'
				}
			>
				{shown}
			</pre>
			{left > 0 && (
				<p className="m-0 mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
					{left.toLocaleString()} more characters.
					{more && (
						<SmallButton onClick={() => void go()} disabled={state === 'reading'}>
							Show more
						</SmallButton>
					)}
					{state === 'failed' && <span role="alert">That didn’t work.</span>}
				</p>
			)}
		</div>
	);
}

function Changed({
	file,
	cwd,
	named,
}: {
	file: ReplayDetail['files'][number];
	cwd: string | null;
	named: boolean;
}) {
	const path = fromHere(file.path, cwd);
	return (
		<div className="flex flex-col gap-2">
			{named && (
				<h3 className="m-0 font-mono text-xs font-medium text-foreground [overflow-wrap:anywhere]">
					{path}
				</h3>
			)}
			{file.hunks.map((h, i) => (
				<Lines
					// biome-ignore lint/suspicious/noArrayIndexKey: a step never changes, and two may begin at the same line
					key={i}
					rows={rowsOf(h)}
					label={`Change ${i + 1} of ${file.hunks.length} in ${path}`}
				/>
			))}
			{file.is !== undefined && <Compared file={file} path={path} />}
			{file.hunks.length === 0 && file.is === undefined && (
				<Quiet>The record doesn’t say what changed in it.</Quiet>
			)}
			{file.clipped && <Quiet>There is more than can be shown here.</Quiet>}
		</div>
	);
}

/** The engine said what was there and what is, not in which line. */
function Compared({ file, path }: { file: ReplayDetail['files'][number]; path: string }) {
	const { lines, numbered } = useMemo(
		() => diffLines({ path, oldText: file.was ?? null, newText: file.is ?? '' }),
		[file, path]
	);
	const parts: ChangeRow[][] = [[]];
	lines.forEach((l, i) => {
		if (l.mark === '…') parts.push([]);
		else parts.at(-1)?.push({ mark: l.mark as ChangeRow['mark'], n: l.n ?? i, text: l.text });
	});
	return parts.map((rows, i) => (
		<Lines
			// biome-ignore lint/suspicious/noArrayIndexKey: a step never changes
			key={i}
			rows={rows}
			numbered={numbered}
			label={`Change ${i + 1} of ${parts.length} in ${path}`}
		/>
	));
}

function Quiet({ children }: { children: ReactNode }) {
	return <p className="m-0 text-muted-foreground">{children}</p>;
}

export function rowsOf(h: { oldStart: number; newStart: number; lines: string[] }): ChangeRow[] {
	let [old, now] = [h.oldStart, h.newStart];
	const rows: ChangeRow[] = [];
	for (const line of h.lines) {
		const mark = line[0];
		// `\ No newline at end of file`
		if (mark !== ' ' && mark !== '+' && mark !== '-') continue;
		rows.push({ mark, n: mark === '-' ? old : now, text: line.slice(1) });
		if (mark !== '+') old++;
		if (mark !== '-') now++;
	}
	return rows;
}
