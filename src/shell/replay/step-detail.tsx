// One step in full. All of it is somebody's text, and is shown as that: nothing in it is drawn,
// opened or fetched.

import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';

import { queryKeys } from '@/lib/query-keys';
import { formatClock } from '@/lib/relative-time';
import {
	type ChangeRow,
	type ReplayDetail,
	type ReplayInWsl,
	type ReplayText,
	sessionReplayStep,
} from '@/lib/tauri-cmd';
import { Lines, Notice, SmallButton } from '@/shell/changes/bits';
import { errorText } from '@/shell/settings/section';
import { stripAnsi } from '@/terminal/pty-output-buffer';

import { fromHere, printed, type Raw, type Step, secondsOf, timeWords, wordsOf } from './model';

export function StepDetail({
	sessionId,
	step,
	cwd,
	live,
	wsl = null,
	onBack,
}: {
	sessionId: string;
	step: Step;
	cwd: string | null;
	live: boolean;
	wsl?: ReplayInWsl | null;
	onBack: () => void;
}) {
	const words = wordsOf(step, cwd);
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
					<Part
						key={`${raw.off}:${raw.part}`}
						sessionId={sessionId}
						raw={raw}
						cwd={cwd}
						live={live}
						wsl={wsl}
						many={all.length > 1}
					/>
				))}
			</div>
		</section>
	);
}

/** What of a step the record has, and how it went. */
function Part({
	sessionId,
	raw,
	cwd,
	live,
	wsl,
	many,
}: {
	sessionId: string;
	raw: Raw;
	cwd: string | null;
	live: boolean;
	wsl: ReplayInWsl | null;
	many: boolean;
}) {
	const [open, setOpen] = useState(!many);
	const result = raw.result?.off ?? null;
	const step = { off: raw.off, part: raw.part, result };
	const detail = useQuery({
		queryKey: queryKeys.replay.step(sessionId, raw.off, raw.part, result),
		queryFn: () => sessionReplayStep(sessionId, step, 0, wsl),
		enabled: open && raw.kind !== 'mark' && raw.kind !== 'other',
		// A line of a record is never written again.
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: 60_000,
		retry: false,
	});
	if (raw.kind === 'mark' || raw.kind === 'other') {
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
	) : !detail.data ? (
		<p role="status" className="m-0 text-muted-foreground">
			Reading…
		</p>
	) : (
		<Shown
			sessionId={sessionId}
			step={step}
			raw={raw}
			d={detail.data}
			cwd={cwd}
			live={live}
			wsl={wsl}
			many={many}
		/>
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
	sessionId,
	step,
	raw,
	d,
	cwd,
	live,
	wsl,
	many,
}: {
	sessionId: string;
	step: { off: number; part: number; result: number | null };
	raw: Raw;
	d: ReplayDetail;
	cwd: string | null;
	live: boolean;
	wsl: ReplayInWsl | null;
	many: boolean;
}) {
	const more = (from: number, of: 'text' | 'output') =>
		sessionReplayStep(sessionId, step, from, wsl).then((r) => r[of]);
	const tool = raw.kind === 'tool' ? raw : null;
	const run = tool?.act === 'run';
	const took = secondsOf(raw);
	const { result } = raw;
	// The output of a command that failed begins with what the notice says already.
	const exit = result?.exit == null || result.ok ? '' : `Exit code ${result.exit}`;
	const empty = d.output.all + d.errors.all + d.files.length + d.pictures === 0;
	return (
		<>
			{tool && !many && tool.act !== 'run' && /[\\/]/.test(tool.target) && (
				<p className="m-0 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
					{fromHere(tool.target, cwd)}
				</p>
			)}
			{d.text.all > 0 && (
				<Block
					label={run ? 'The command' : raw.kind === 'you' ? 'What you wrote' : 'What Claude said'}
					mono={run}
					text={d.text}
					more={(from) => more(from, 'text')}
				/>
			)}
			{result?.denied && <Notice kind="warn" title="This wasn’t allowed, so it didn’t happen" />}
			{result && !result.ok && !result.denied && (
				<Notice
					kind="danger"
					title={result.exit === null ? 'It failed' : `It failed with exit code ${result.exit}`}
				/>
			)}
			{tool && !result && (
				<p role="status" className="m-0 text-muted-foreground">
					{live ? 'Still running.' : 'What came of it isn’t in the record.'}
				</p>
			)}
			{d.files.map((f, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: a step never changes
				<Changed key={i} file={f} cwd={cwd} named={tool?.act !== 'edit'} />
			))}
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
			{d.errors.all > 0 && <Block label="Errors and warnings" mono text={d.errors} />}
			{d.pictures > 0 && (
				<p className="m-0 text-muted-foreground">
					{d.pictures === 1 ? 'A picture belongs' : `${d.pictures} pictures belong`} to it. Pictures
					aren’t shown here.
				</p>
			)}
			{tool?.act === 'agent' && (
				<p className="m-0 text-muted-foreground">
					What the other agent did, step by step, isn’t shown here.
				</p>
			)}
			{result?.ok && run && empty && (
				<p className="m-0 text-muted-foreground">It printed nothing.</p>
			)}
			{result && run && took !== null && took >= 1 && (
				<p className="m-0 text-xs text-muted-foreground">It took {timeWords(took)}.</p>
			)}
		</>
	);
}

/** A text as it is: no colours, no links, no pictures. */
function Block({
	label,
	text,
	mono = false,
	without,
	more,
}: {
	label: string;
	text: ReplayText;
	mono?: boolean;
	/** Left out where it is the beginning. */
	without?: string;
	more?: (from: number) => Promise<ReplayText>;
}) {
	const [rest, setRest] = useState<ReplayText[]>([]);
	const [state, setState] = useState<'' | 'reading' | 'failed'>('');
	const whole = useMemo(() => [text, ...rest].map((t) => t.text).join(''), [text, rest]);
	const shown = useMemo(() => {
		const all = mono ? printed(whole, stripAnsi) : whole;
		return without && all.startsWith(without) ? all.slice(without.length) : all;
	}, [mono, whole, without]);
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
			{file.hunks.length === 0 && <Quiet>The record doesn’t say what changed in it.</Quiet>}
			{file.clipped && <Quiet>There is more than can be shown here.</Quiet>}
		</div>
	);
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
