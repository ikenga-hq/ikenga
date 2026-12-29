// What a whole session came to: shown where a step is shown. It leads to the steps and to Changes,
// and changes nothing itself.

import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { type ReactNode, useState } from 'react';

import { modelName } from '@/conversation/engine-models';
import { money } from '@/conversation/text';
import { formatClock } from '@/lib/relative-time';
import { queryKeys } from '@/lib/query-keys';
import { SmallButton } from '@/shell/changes/bits';

import { fromHere, type Step, timeWords, wordsOf } from './model';
import type { Source } from './source';
import type { ChangedFile, Summary } from './summary';

/** More are behind "Show all". */
const FEW = 8;

export function SummaryView({
	summary,
	source,
	cwd,
	live,
	engine,
	model,
	cost,
	ofAgent,
	onStep,
	onFile,
	onChanges,
	onBack,
}: {
	summary: Summary;
	source: Source;
	cwd: string | null;
	live: boolean;
	engine: string;
	model: string | null;
	/** What the log or the record says. */
	cost: number | null;
	/** One that it had at work: what that cost by itself nobody says. */
	ofAgent: boolean;
	onStep: (step: Step) => void;
	onFile: (file: ChangedFile) => void;
	onChanges?: () => void;
	onBack: () => void;
}) {
	const kept = useQuery({
		queryKey: queryKeys.replay.cost(source.key),
		queryFn: () => source.cost?.() ?? null,
		enabled: source.cost !== undefined,
		staleTime: 0,
		refetchInterval: live ? 5000 : false,
		retry: false,
	});
	// Each can be behind the other, and it only grows.
	const usd = Math.max(kept.data ?? 0, cost ?? 0);
	const { files, requests, tools, byCommands, failed } = summary;
	const words = (s: Step) => wordsOf(s, cwd, live, engine);
	const waiting = requests.filter(
		({ raw }) => (raw.kind === 'asked' || raw.kind === 'question') && !raw.answer
	).length;
	return (
		<section className="flex h-full min-h-0 flex-col" aria-label="Summary">
			<header className="flex min-h-9 shrink-0 items-center gap-2.5 border-b border-border bg-[var(--bg-surface)] py-1.5 pl-3.5 pr-2">
				<SmallButton
					quiet
					onClick={onBack}
					aria-label="Back to the steps"
					className="-ml-2 px-1.5 @min-[44rem]/replay:hidden"
				>
					<ArrowLeft aria-hidden className="h-4 w-4" />
				</SmallButton>
				<h2 className="m-0 min-w-0 flex-1 text-[13px] font-semibold text-foreground">Summary</h2>
			</header>
			<div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-3.5" data-replay-summary>
				<dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1.5">
					<Fact name="Time">
						{summary.seconds === null
							? 'Not known'
							: `${timeWords(summary.seconds)}, from the first step to the last`}
					</Fact>
					{!ofAgent && (
						<>
							<Fact name="Cost">
								{usd > 0 ? money(usd) : 'Not known'}
								{usd > 0 && live && ' so far'}
							</Fact>
							<Fact name="Agent">{engine}</Fact>
						</>
					)}
					<Fact name="Model">{model ? modelName(model) : 'Not known'}</Fact>
				</dl>

				<Part
					title="Changed files"
					note={count(files.length, 'file')}
					all={files}
					none="No step changed a file."
					row={(f) => (
						<Line
							key={f.key}
							onClick={() => onFile(f)}
							label={`Show the steps about ${fromHere(f.path, cwd)}`}
							mono
							end={<Counts {...f} />}
						>
							{fromHere(f.path, cwd)}
						</Line>
					)}
				>
					{byCommands > 0 && (
						<p className="m-0 text-muted-foreground">
							{byCommands === 1 ? 'A command' : `${byCommands} commands`} changed files too. What
							changed is with {byCommands === 1 ? 'its step' : 'their steps'}.
						</p>
					)}
					{onChanges && (files.length > 0 || byCommands > 0) && (
						<div>
							<SmallButton onClick={onChanges}>See all changes</SmallButton>
						</div>
					)}
				</Part>

				{(source.kind === 'log' || requests.length > 0) && (
					<Part
						title="Requests"
						note={waiting > 0 ? `${waiting} waiting` : count(requests.length, 'request')}
						all={requests}
						none="It asked for nothing."
						row={(s) => (
							<Line key={s.key} onClick={() => onStep(s)} end={clock(s)}>
								{words(s).title}
								<small className="block truncate text-xs text-muted-foreground">
									{words(s).sub}
								</small>
							</Line>
						)}
					/>
				)}

				<Part
					title="Last tools"
					note={`${summary.uses} in all${failed > 0 ? `, ${failed} failed` : ''}`}
					all={tools.slice(-5).reverse()}
					none="It used no tools."
					row={(s) => (
						<Line key={s.key} onClick={() => onStep(s)} end={clock(s)}>
							{words(s).title}
						</Line>
					)}
				/>
				{summary.away && (
					<p className="m-0 text-muted-foreground">
						It also went on in a terminal. What was done there isn’t in here.
					</p>
				)}
			</div>
		</section>
	);
}

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
const clock = (s: Step) => (s.raw.at ? formatClock(new Date(s.raw.at)) : '');

function Fact({ name, children }: { name: string; children: ReactNode }) {
	return (
		<>
			<dt className="text-muted-foreground">{name}</dt>
			<dd className="m-0 [overflow-wrap:anywhere]">{children}</dd>
		</>
	);
}

function Counts({ added, removed }: { added: number; removed: number }) {
	if (added + removed === 0) return null;
	return (
		<>
			<span className="sr-only">{`${added} added, ${removed} removed`}</span>
			<span aria-hidden>
				{added > 0 && <span className="text-[var(--live-text,var(--live))]">+{added}</span>}{' '}
				{removed > 0 && <span className="text-[var(--danger-text)]">−{removed}</span>}
			</span>
		</>
	);
}

function Part<T>({
	title,
	note,
	all,
	none,
	row,
	children,
}: {
	title: string;
	note: string;
	all: readonly T[];
	none: string;
	row: (item: T) => ReactNode;
	children?: ReactNode;
}) {
	const [whole, setWhole] = useState(false);
	return (
		<section aria-label={title} className="flex flex-col gap-2">
			<h3 className="m-0 flex items-baseline gap-2 text-[13px] font-semibold text-foreground">
				{title}
				<span className="text-xs font-normal text-muted-foreground">{all.length > 0 && note}</span>
			</h3>
			{all.length === 0 ? (
				<p className="m-0 text-muted-foreground">{none}</p>
			) : (
				<ul className="m-0 list-none overflow-hidden rounded-[var(--radius-md)] border border-border p-0">
					{(whole ? all : all.slice(0, FEW)).map(row)}
				</ul>
			)}
			{!whole && all.length > FEW && (
				<div>
					<SmallButton onClick={() => setWhole(true)}>Show all {all.length}</SmallButton>
				</div>
			)}
			{children}
		</section>
	);
}

function Line({
	onClick,
	label,
	mono,
	end,
	children,
}: {
	onClick: () => void;
	label?: string;
	mono?: boolean;
	end?: ReactNode;
	children: ReactNode;
}) {
	return (
		<li className="border-b border-[var(--border-soft)] last:border-b-0">
			<button
				type="button"
				onClick={onClick}
				title={label}
				className="flex min-h-8 w-full items-center gap-3 px-3 py-1.5 text-left text-[13px] text-foreground outline-none hover:bg-[var(--bg-raised)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
			>
				<span className={`min-w-0 flex-1 truncate ${mono ? 'font-mono text-xs' : ''}`}>
					{children}
				</span>
				<span className="shrink-0 text-xs tabular-nums text-muted-foreground">{end}</span>
			</button>
		</li>
	);
}
