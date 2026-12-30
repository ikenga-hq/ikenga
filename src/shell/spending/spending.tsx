// Settings › Spending: what people and agents spent on AI in a month, the
// limits, and the requests to go past one.
//
// - The host decides what the reader sees: the owner gets everyone, anyone
//   else only their own part, and no controls (`can_manage`).
// - Limits and requests are about now, so a past month shows figures only.
// - Someone alone on their own computer isn't shown a list of people: their
//   line is the total.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type ReactNode, useId, useRef, useState } from 'react';

import { SpendAnswer } from '@/components/spending/answer';
import { cn } from '@/components/ui/utils';
import { parseAccessError } from '@/lib/access/client';
import {
	invalidateSpending,
	spendingQueryOptions,
	useSpendingLiveSync,
} from '@/lib/queries/spending';
import {
	allowed,
	amount,
	monthName,
	monthsBack,
	nothingSpent,
	providerName,
	runsNotKnown,
	share,
	spent,
} from '@/lib/spending';
import type { SpendingOverview, SpendLine, SpendRequest } from '@/lib/tauri-cmd';
import { CARD } from '@/shell/home/section';
import { EmptyCard, Initial, Note } from '@/shell/people/parts';
import { PageAction } from '@/shell/settings/header';
import {
	SELECT,
	SettingsBody,
	SettingsCard,
	SettingsFailed,
	SettingsLoading,
	SettingsRow,
	State,
} from '@/shell/settings/section';

import { EditableLimit, type LimitOf } from './limit';

/** An agent that ran without a name of its own. */
export const NO_NAME = 'Agent with no name';

const why = (e: unknown) => parseAccessError(e).message;

export function SpendingPage() {
	const root = useRef<HTMLDivElement>(null);
	const qc = useQueryClient();
	useSpendingLiveSync();
	const [picked, setPicked] = useState<string | null>(null);
	const current = useQuery(spendingQueryOptions(null));
	const now = current.data?.month ?? null;
	const month = picked === now ? null : picked;
	const past = useQuery({ ...spendingQueryOptions(month), enabled: month !== null });
	const view = month === null ? current : past;
	const changed = () => invalidateSpending(qc);

	return (
		<div
			ref={root}
			tabIndex={-1}
			data-spending={view.data ? 'ready' : view.isError ? 'failed' : 'loading'}
			// `relative`: words for a screen reader stay in the part that scrolls.
			className="@container/spend relative outline-none"
		>
			{now && (
				<PageAction near={root}>
					<select
						aria-label="Month"
						value={month ?? now}
						onChange={(e) => setPicked(e.target.value)}
						className={SELECT}
					>
						{monthsBack(now).map((m) => (
							<option key={m} value={m}>
								{monthName(m, now)}
							</option>
						))}
					</select>
				</PageAction>
			)}
			<SettingsBody>
				{view.isError && view.data && (
					<Note tone="failed" title="Couldn’t refresh this. It may be out of date.">
						{why(view.error)}
					</Note>
				)}
				{view.data ? (
					<Month
						data={view.data}
						now={now ?? view.data.month}
						past={month !== null}
						onChanged={changed}
					/>
				) : view.isError ? (
					<div className={CARD}>
						<SettingsFailed
							what="Couldn’t read what was spent"
							why={why(view.error)}
							onRetry={() => void view.refetch()}
						/>
					</div>
				) : (
					<div className={CARD}>
						<SettingsLoading label="Reading what was spent…" />
					</div>
				)}
				<HowItWorks />
			</SettingsBody>
		</div>
	);
}

function Month({
	data,
	now,
	past,
	onChanged,
}: {
	data: SpendingOverview;
	/** The current month: a year is named only when it isn't this one. */
	now: string;
	past: boolean;
	onChanged: () => Promise<void>;
}) {
	const name = monthName(data.month, now);
	const alone = data.people.every((p) => p.id === data.me);
	const canChange = data.can_manage && !past;
	const empty = nothingSpent(data);
	const mine: SpendLine = data.people.find((p) => p.id === data.me) ?? {
		id: data.me,
		name: '',
		spent_usd: data.total_usd,
		unpriced_runs: 0,
		limit_usd: null,
		limit_source: null,
		extra_usd: 0,
		state: 'ok',
	};
	return (
		<>
			{!past &&
				data.requests.map((r) => (
					<Request
						key={r.id}
						request={r}
						data={data}
						month={monthName(r.month, now)}
						onAnswered={() => void onChanged()}
					/>
				))}
			{alone ? (
				<Total
					data={data}
					line={mine}
					name={name}
					past={past}
					edit={canChange ? aloneLimit(mine, data) : null}
					onChanged={onChanged}
				/>
			) : (
				<Total data={data} line={null} name={name} past={past} edit={null} onChanged={onChanged} />
			)}
			{empty && (
				<EmptyCard title={past ? `Nothing recorded for ${name}` : `Nothing spent yet in ${name}`}>
					{past
						? 'No agent ran that month, or Ikenga didn’t record costs yet.'
						: 'A cost shows here once an agent has done something.'}
				</EmptyCard>
			)}
			<Lines data={data} alone={alone} month={name} canChange={canChange} onChanged={onChanged} />
			{canChange && <Defaults data={data} alone={alone} onChanged={onChanged} />}
			{data.providers.length > 0 && <Providers data={data} />}
			<SettingsCard title="Your own sign-in" anchor="own-sign-in">
				<SettingsRow
					label={
						data.own_sign_in_usd > 0
							? `${spent(data.own_sign_in_usd)} at list price`
							: `Nothing in ${name}`
					}
					desc="Runs on your own plan. Only you see this. It isn’t counted above, or towards a limit."
				/>
			</SettingsCard>
		</>
	);
}

export function limitOf(
	line: SpendLine,
	scope: 'person' | 'agent',
	data: SpendingOverview
): LimitOf {
	const own = scope === 'person' && line.id === data.me;
	return {
		scope,
		subjectId: line.id,
		name: own ? 'you' : line.name || NO_NAME,
		limitUsd: line.limit_usd,
		source: line.limit_source === 'ended' ? null : line.limit_source,
		defaultUsd: scope === 'person' ? data.defaults.person_usd : data.defaults.agent_usd,
		spentUsd: line.spent_usd,
		extraUsd: line.extra_usd,
	};
}

/** Alone, your own limit is the limit on everything. A default for "each
 *  person" is only offered where one was set. */
function aloneLimit(line: SpendLine, data: SpendingOverview): LimitOf {
	const of = limitOf(line, 'person', data);
	return {
		...of,
		name: 'everything together',
		defaultUsd: data.defaults.person_usd === null ? undefined : data.defaults.person_usd,
	};
}

// ─── the total ───────────────────────────────────────────────────────────────

/** `line`: the reader's own, when the total is theirs alone. */
function Total({
	data,
	line,
	name,
	past,
	edit,
	onChanged,
}: {
	data: SpendingOverview;
	line: SpendLine | null;
	name: string;
	past: boolean;
	edit: LimitOf | null;
	onChanged: () => Promise<void>;
}) {
	const most = line && allowed(line);
	const from = new Date(data.month_ends_at).toLocaleDateString(undefined, {
		month: 'long',
		day: 'numeric',
	});
	const body = (button: ReactNode) => (
		<div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3.5">
			<div className="min-w-0 flex-1 basis-56">
				<p className="m-0 text-[15px] font-semibold tabular-nums text-foreground">
					{spent(data.total_usd)}
					{most !== null && ` of ${amount(most)}`} in {name}
				</p>
				<p className="m-0 pt-0.5 text-xs leading-relaxed text-muted-foreground">
					{line
						? data.can_manage
							? 'All your agents together.'
							: 'You and your agents. The owner sets the limits.'
						: 'Everyone and their agents.'}
					{!past && ` It starts again at $0 on ${from}.`}
				</p>
				{line && <Extra line={line} />}
				{line && line.unpriced_runs > 0 && (
					<p className="m-0 pt-0.5 text-xs text-muted-foreground">
						Not in this figure: {runsNotKnown(line.unpriced_runs)}.
					</p>
				)}
			</div>
			{line && most !== null && (
				<div className="flex min-w-0 basis-56 flex-col gap-1.5">
					<Bar line={line} />
					<HowClose line={line} />
				</div>
			)}
			{button}
		</div>
	);
	return (
		<section aria-label={`Spent in ${name}`} data-setting="spending" className={CARD}>
			{edit ? (
				<EditableLimit of={edit} onSaved={onChanged}>
					{body}
				</EditableLimit>
			) : (
				body(null)
			)}
		</section>
	);
}

export function Bar({ line }: { line: SpendLine }) {
	const part = share(line);
	if (part === null) return null;
	return (
		<div
			role="img"
			aria-label={`${part}% of the limit`}
			className="h-1.5 w-full overflow-hidden rounded-full border border-[var(--edge)] bg-[var(--bg-base)]"
		>
			<div
				className={cn(
					'h-full',
					line.state === 'ok' && 'bg-[var(--fg)]',
					line.state === 'near' && 'bg-[var(--achievement-mark)]',
					line.state === 'reached' && 'bg-[var(--danger-mark)]'
				)}
				style={{ width: `${part}%` }}
			/>
		</div>
	);
}

export function HowClose({ line }: { line: SpendLine }) {
	if (allowed(line) === null) return null;
	if (line.limit_source === 'ended') return <State tone="quiet">Access ended</State>;
	switch (line.state) {
		case 'reached':
			return <State tone="failed">Limit reached</State>;
		case 'near':
			return <State tone="needs">Near the limit</State>;
		default:
			return <State tone="quiet">Fine</State>;
	}
}

function Extra({ line }: { line: SpendLine }) {
	if (line.limit_usd === null || line.extra_usd <= 0) return null;
	return (
		<span className="block text-xs text-muted-foreground">
			{amount(line.limit_usd)}, and {amount(line.extra_usd)} more this month
		</span>
	);
}

// ─── by person and agent ─────────────────────────────────────────────────────

/** One row in a narrow pane is a small card, in a wide one a line of a table. */
const GRID =
	'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 px-4 text-[13px] @min-[42rem]/spend:grid-cols-[minmax(0,1.6fr)_7rem_minmax(4rem,1fr)_7rem_8rem_4.5rem]';
const AT = {
	who: 'col-start-1 row-start-1',
	state:
		'col-start-2 row-start-1 justify-self-end @min-[42rem]/spend:col-start-5 @min-[42rem]/spend:justify-self-start',
	spent: 'col-start-1 row-start-2 @min-[42rem]/spend:col-start-2 @min-[42rem]/spend:row-start-1',
	limit:
		'col-start-2 row-start-2 text-right @min-[42rem]/spend:col-start-4 @min-[42rem]/spend:row-start-1 @min-[42rem]/spend:text-left',
	bar: 'col-span-2 row-start-3 @min-[42rem]/spend:col-span-1 @min-[42rem]/spend:col-start-3 @min-[42rem]/spend:row-start-1',
	change:
		'col-start-1 row-start-4 -ml-3 justify-self-start @min-[42rem]/spend:col-start-6 @min-[42rem]/spend:row-start-1 @min-[42rem]/spend:ml-0 @min-[42rem]/spend:-mr-3 @min-[42rem]/spend:justify-self-end',
} as const;

function Lines({
	data,
	alone,
	month,
	canChange,
	onChanged,
}: {
	data: SpendingOverview;
	alone: boolean;
	month: string;
	canChange: boolean;
	onChanged: () => Promise<void>;
}) {
	const known = new Set(data.people.map((p) => p.id));
	const rows: { line: SpendLine; scope: 'person' | 'agent' }[] = alone
		? data.agents.map((line) => ({ line, scope: 'agent' }))
		: [
				...data.people.flatMap((p) => [
					{ line: p, scope: 'person' as const },
					...data.agents
						.filter((a) => a.person_id === p.id)
						.map((line) => ({ line, scope: 'agent' as const })),
				]),
				...data.agents
					.filter((a) => !known.has(a.person_id))
					.map((line) => ({ line, scope: 'agent' as const })),
			];
	if (rows.length === 0) return null;
	const title = alone ? 'By agent' : 'By person and agent';
	return (
		<SettingsCard
			flush
			title={title}
			anchor="spending-by-agent"
			desc={
				alone ? undefined : 'A person’s figure includes their agents, so the rows add up to more.'
			}
		>
			<div className={CARD}>
				<div
					aria-hidden
					className={cn(
						GRID,
						'hidden border-b border-border-soft py-2.5 text-xs font-medium text-muted-foreground @min-[42rem]/spend:grid'
					)}
				>
					<span>Who</span>
					<span>{month}</span>
					<span>Of the limit</span>
					<span>Limit</span>
					<span>Now</span>
				</div>
				<ul aria-label={title} className="divide-y divide-border-soft">
					{rows.map(({ line, scope }) => (
						<li key={`${scope}:${line.id}`} data-spend-line={`${scope}:${line.id}`}>
							{canChange && line.limit_source !== 'ended' ? (
								<EditableLimit of={limitOf(line, scope, data)} onSaved={onChanged}>
									{(button) => (
										<Line line={line} scope={scope} me={data.me} alone={alone} button={button} />
									)}
								</EditableLimit>
							) : (
								<Line line={line} scope={scope} me={data.me} alone={alone} button={null} />
							)}
						</li>
					))}
				</ul>
			</div>
		</SettingsCard>
	);
}

function Line({
	line,
	scope,
	me,
	alone,
	button,
}: {
	line: SpendLine;
	scope: 'person' | 'agent';
	me: string;
	alone: boolean;
	button: ReactNode;
}) {
	const most = allowed(line);
	const person = scope === 'person';
	const onlyUnknown = line.spent_usd === 0 && line.unpriced_runs > 0;
	return (
		<div className={cn(GRID, 'py-3')}>
			<div
				className={cn(
					AT.who,
					'flex min-w-0 items-center gap-2.5 text-foreground',
					person && 'font-medium',
					!person && !alone && 'pl-9'
				)}
			>
				{person && <Initial name={line.name} />}
				<span className="min-w-0 [overflow-wrap:anywhere]">
					{person ? (
						<>
							{line.name}
							{line.id === me && ', you'}
						</>
					) : (
						<Link
							to="/settings/access"
							search={{ agent: line.id }}
							className="underline decoration-[var(--edge)] underline-offset-2 hover:decoration-current"
						>
							{line.name || NO_NAME}
						</Link>
					)}
				</span>
			</div>
			<div className={cn(AT.spent, 'tabular-nums text-foreground')}>
				<span className="sr-only">Spent: </span>
				{!onlyUnknown && spent(line.spent_usd)}
				{line.unpriced_runs > 0 && (
					<span className="block text-xs text-muted-foreground">
						{!onlyUnknown && <span className="sr-only">, and </span>}
						{runsNotKnown(line.unpriced_runs)}
					</span>
				)}
			</div>
			<div className={cn(AT.bar, most === null && 'hidden @min-[42rem]/spend:block')}>
				<Bar line={line} />
			</div>
			<div className={cn(AT.limit, 'tabular-nums text-foreground')}>
				{most === null ? (
					<span className="text-muted-foreground">No limit</span>
				) : (
					<>
						<span className="@min-[42rem]/spend:sr-only">Limit </span>
						{amount(most)}
						<Extra line={line} />
					</>
				)}
			</div>
			<div className={AT.state}>
				<HowClose line={line} />
			</div>
			{button && <div className={AT.change}>{button}</div>}
		</div>
	);
}

// ─── limits, requests, providers ─────────────────────────────────────────────

function Defaults({
	data,
	alone,
	onChanged,
}: {
	data: SpendingOverview;
	alone: boolean;
	onChanged: () => Promise<void>;
}) {
	const rows = [
		...(alone
			? []
			: [{ scope: 'person', label: 'Each person', usd: data.defaults.person_usd } as const]),
		{ scope: 'agent', label: 'Each agent', usd: data.defaults.agent_usd } as const,
	];
	return (
		<SettingsCard
			title="Default limits"
			anchor="spending-limits"
			desc={`For a month, unless ${alone ? 'an agent has its own limit' : 'they have their own limit'}. Without one, nothing warns or stops.`}
		>
			{rows.map(({ scope, label, usd }) => (
				<div key={scope} data-spend-default={scope}>
					<EditableLimit
						of={{
							scope,
							subjectId: null,
							name: label.toLowerCase(),
							limitUsd: usd,
							source: null,
						}}
						onSaved={onChanged}
					>
						{(button) => (
							<SettingsRow label={label}>
								<div className="flex items-center gap-2 text-[13px] tabular-nums text-foreground">
									{usd === null ? (
										<span className="text-muted-foreground">No limit</span>
									) : (
										`${amount(usd)} a month`
									)}
									{button}
								</div>
							</SettingsRow>
						)}
					</EditableLimit>
				</div>
			))}
		</SettingsCard>
	);
}

function Request({
	request,
	data,
	month,
	onAnswered,
}: {
	request: SpendRequest;
	data: SpendingOverview;
	month: string;
	onAnswered: () => void;
}) {
	const you = request.scope === 'person' && request.subject_id === data.me;
	const whose = you ? 'your' : request.scope === 'agent' ? 'its' : 'their';
	const who = you ? 'You' : request.subject_name || NO_NAME;
	// The request holds the limit alone. The line adds what was allowed on top
	// already, for the month it is about.
	const line =
		request.month === data.month
			? (request.scope === 'person' ? data.people : data.agents).find(
					(l) => l.id === request.subject_id
				)
			: undefined;
	const limit = (line && allowed(line)) ?? request.limit_usd;
	return (
		<Note
			tone="warn"
			data-spend-request={request.id}
			title={`${who} reached ${whose} ${amount(limit)} limit`}
		>
			<p className="m-0">
				{spent(request.spent_usd)} spent in {month}. Until {data.can_manage ? 'you' : 'the owner'}{' '}
				{data.can_manage ? 'answer' : 'answers'}, Claude conversations start nothing new and
				messages wait.
			</p>
			{data.can_manage && (
				<div className="pt-3">
					<SpendAnswer
						requestId={request.id}
						limitUsd={request.limit_usd}
						about={who}
						onAnswered={onAnswered}
					/>
				</div>
			)}
		</Note>
	);
}

const BASIS: Record<SpendingOverview['providers'][number]['basis'], string> = {
	reported: 'Reported by the tool that ran',
	worked_out: 'Worked out from list prices',
	mixed: 'Partly reported, partly worked out from list prices',
};

function Providers({ data }: { data: SpendingOverview }) {
	return (
		<SettingsCard title="By provider">
			{data.providers.map((p) => (
				<SettingsRow key={p.provider} label={providerName(p.provider)} desc={BASIS[p.basis]}>
					<span className="text-[13px] tabular-nums text-foreground">{spent(p.spent_usd)}</span>
				</SettingsRow>
			))}
		</SettingsCard>
	);
}

function HowItWorks() {
	const id = useId();
	return (
		<section
			aria-labelledby={id}
			className="border-t border-border-soft pt-4 text-[13px] leading-relaxed text-muted-foreground"
		>
			<h2 id={id} className="m-0 text-sm font-semibold text-foreground">
				How far to trust this
			</h2>
			<ul className="m-0 flex max-w-[80ch] list-disc flex-col gap-1 pt-1.5 pl-5">
				<li>These figures are estimates. Your provider’s bill is the final word.</li>
				<li>At 80% of a limit, Ikenga warns the owner and the person it’s about.</li>
				<li>
					At the limit, conversations and runs start nothing new until the owner allows more. That
					goes for Claude, Codex and OpenCode, and for a conversation that is switched between them.
					A turn that is running finishes, so a figure can end a little over.
				</li>
				<li>
					Only Claude can be told how much is left. A turn of another tool can go further over. Off
					the shared key, Codex doesn’t say what it costs, so that use isn’t in these figures.
				</li>
				<li>
					On a shared key, Claude, Codex and OpenCode in a terminal stop too. Other terminals only
					get the warning. For a stop that covers everything, set a monthly limit at your provider
					too.
				</li>
			</ul>
		</section>
	);
}
