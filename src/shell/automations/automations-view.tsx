// Automations: what failed, what is on a clock, what is paused and what comes
// from packages, with the picked one beside the list.

import { ExternalLink, MoreHorizontal, Package, Plus } from 'lucide-react';
import { useState } from 'react';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/components/ui/utils';
import { usePaneStore } from '@/lib/panes/pane-store';
import { useOnline } from '@/lib/pwa/use-online';
import { isRemoteWebSession } from '@/lib/tauri-cmd';
import { useNow } from '@/lib/use-now';
import { dayAndTime, onDay } from '@/lib/work-lists/words';
import { PanelButton } from '@/components/ui/panel-button';
import { StateMark } from '@/shell/notifications/needs-you-row';
import {
	CouldNotRead,
	Empty,
	Group,
	ItemRow,
	Notice,
	Offline,
	Reading,
} from '@/shell/work-lists/list';
import { FIELD, Facts, ListPage } from '@/shell/work-lists/page';
import { type AutomationActions, useAutomationActions } from './actions';
import { AutomationForm } from './automation-form';
import {
	type AutomationGroup,
	groupOf,
	lastRunText,
	outcomeOf,
	tookText,
	whenText,
} from './groups';
import { LastRunSection } from './last-run';
import { RecentRuns } from './recent-runs';
import type { AutomationRow } from './types';
import { useMayNot } from './use-access';
import { useAutomations } from './use-automations';

const GROUPS: readonly [AutomationGroup, string][] = [
	['failed', 'Failed'],
	['scheduled', 'On a schedule'],
	['paused', 'Paused'],
	['package', 'From packages'],
];

function markOf(r: AutomationRow) {
	if (r.source !== 'agent-ops') return <Package aria-hidden className="h-4 w-4" />;
	const group = groupOf(r);
	return (
		<StateMark
			kind={
				group === 'failed'
					? 'failed'
					: group === 'paused'
						? 'parked'
						: outcomeOf(r) === 'running'
							? 'working'
							: 'done'
			}
		/>
	);
}

/** "Next Tomorrow, 02:00", or why there is no time to show. */
function asideOf(r: AutomationRow, now: number): string {
	if (groupOf(r) === 'failed' && r.lastRunAtMs) return dayAndTime(r.lastRunAtMs, now);
	if (r.paused || !r.cronWords) return '';
	return r.nextRunAtMs ? `Next ${onDay(r.nextRunAtMs, now)}` : '';
}

function RunButton({
	row,
	actions,
	reason,
	kind,
}: {
	row: AutomationRow;
	actions: AutomationActions;
	reason: string | null;
	kind: 'outline' | 'quiet';
}) {
	const busy = actions.doing(row.id) === 'run' || outcomeOf(row) === 'running';
	return (
		<PanelButton
			kind={kind}
			aria-label={`Run ${row.name} now`}
			aria-disabled={reason !== null || busy}
			title={reason ?? undefined}
			onClick={() => {
				if (!reason && !busy) actions.run(row);
			}}
		>
			{actions.doing(row.id) === 'run' ? 'Starting…' : 'Run now'}
		</PanelButton>
	);
}

function Detail({
	row,
	actions,
	mayNot,
	now,
	onEdit,
}: {
	row: AutomationRow;
	actions: AutomationActions;
	mayNot: (cmd: string) => string | null;
	now: number;
	onEdit: () => void;
}) {
	const problem = actions.problemOf(row.id);
	const busy = actions.doing(row.id) !== null;
	const runReason = mayNot('agent_ops_run_now') ?? row.runNowDisabledReason;
	const editReason = mayNot('agent_ops_upsert_job');
	const gate = (reason: string | null) => ({
		'aria-disabled': reason !== null || busy,
		title: reason ?? undefined,
	});
	return (
		<>
			<div className="flex flex-col gap-1.5">
				<h2 className="text-base font-semibold leading-snug text-foreground [overflow-wrap:anywhere]">
					{row.name}
				</h2>
				<p className="flex items-center gap-2 text-xs text-foreground">
					{markOf(row)}
					{row.source !== 'agent-ops'
						? `From ${row.from}`
						: row.paused
							? 'Paused'
							: outcomeOf(row) === 'failed' && row.lastRunAtMs
								? `Failed ${onDay(row.lastRunAtMs, now)}`
								: lastRunText(row)}
				</p>
			</div>
			{problem && <Notice tone="danger" title={problem} />}
			<LastRunSection row={row} />
			<Facts
				rows={[
					['When', whenText(row)],
					row.cronWords
						? [
								'Next run',
								row.paused
									? 'Not while it is paused'
									: row.nextRunAtMs
										? dayAndTime(row.nextRunAtMs, now)
										: 'Not known',
							]
						: null,
					['Does', row.does],
					[
						row.job?.mode === 'agent' ? 'Instruction' : 'Command',
						<Code key="c" text={row.command} />,
					],
					row.engine ? ['Model', row.engine] : null,
					row.job
						? ['Last run', row.lastRunAtMs ? dayAndTime(row.lastRunAtMs, now) : 'Hasn’t run yet']
						: ['Last run', 'Not recorded'],
					row.lastDurationMs !== null ? ['Took', tookText(row.lastDurationMs)] : null,
					['Declared in', <Code key="f" text={row.filePath} />],
				]}
			/>
			<p className="text-xs text-muted-foreground">
				{row.source === 'agent-ops'
					? 'If this computer is asleep when it should run, that run is skipped, not made up later.'
					: row.source === 'manifest-cron'
						? 'Ikenga runs this while it is open. To change it, change the package.'
						: 'To change it, change the package.'}
			</p>
			{row.job && (
				<div className="flex flex-wrap items-center gap-2 border-t border-border-soft pt-4">
					<RunButton row={row} actions={actions} reason={runReason} kind="outline" />
					<PanelButton kind="outline" {...gate(editReason)} onClick={() => !editReason && onEdit()}>
						Edit
					</PanelButton>
					<PanelButton
						kind="outline"
						{...gate(mayNot('agent_ops_set_enabled'))}
						onClick={() => !busy && !mayNot('agent_ops_set_enabled') && actions.pause(row)}
					>
						{row.paused ? 'Resume' : 'Pause'}
					</PanelButton>
					{!mayNot('agent_ops_delete_job') && (
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<PanelButton kind="quiet" aria-label={`More for ${row.name}`} disabled={busy}>
									<MoreHorizontal aria-hidden className="h-4 w-4" />
								</PanelButton>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" className="text-[13px]">
								<DropdownMenuItem variant="destructive" onSelect={() => void actions.remove(row)}>
									Delete…
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					)}
				</div>
			)}
			{runReason && row.job && (
				<p className="text-xs text-muted-foreground">Run now: {runReason}</p>
			)}
		</>
	);
}

const Code = ({ text }: { text: string }) => <span className="font-mono text-xs">{text}</span>;

export function AutomationsView() {
	const now = useNow(30_000);
	const { rows, state, problems, schedulerUp, agentOpsPkgPath, refetch } = useAutomations();
	const actions = useAutomationActions();
	const mayNot = useMayNot();
	const online = useOnline();
	const offline = isRemoteWebSession() && !online;
	const [picked, setPicked] = useState<string | null>(null);
	const [form, setForm] = useState<{ row: AutomationRow | null } | null>(null);
	const [find, setFind] = useState('');

	const row = rows.find((r) => r.id === picked) ?? null;
	const wanted = find.trim().toLowerCase();
	const found = wanted
		? rows.filter((r) =>
				[r.name, r.command, r.from ?? ''].some((t) => t.toLowerCase().includes(wanted))
			)
		: rows;
	const newReason = mayNot('agent_ops_upsert_job');
	const yours = rows.some((r) => r.source === 'agent-ops');
	const openAgentOps = agentOpsPkgPath && (
		<PanelButton
			kind="outline"
			onClick={() => usePaneStore.getState().navigateFocused(agentOpsPkgPath)}
		>
			<ExternalLink aria-hidden className="mr-1.5 h-4 w-4" />
			Open Agent ops
		</PanelButton>
	);

	return (
		<>
			<ListPage
				testId="automations-page"
				title="Automations"
				lede="Work that starts by itself."
				actions={
					<>
						{openAgentOps}
						<PanelButton
							kind="primary"
							aria-disabled={newReason !== null}
							title={newReason ?? undefined}
							onClick={() => !newReason && setForm({ row: null })}
						>
							<Plus aria-hidden className="mr-1.5 h-4 w-4" />
							New automation
						</PanelButton>
					</>
				}
				detailKey={row?.id ?? null}
				onCloseDetail={() => setPicked(null)}
				detail={
					row && (
						<Detail
							key={row.id}
							row={row}
							actions={actions}
							mayNot={mayNot}
							now={now}
							onEdit={() => setForm({ row })}
						/>
					)
				}
			>
				{offline ? (
					<Offline>
						{rows.length > 0
							? 'This is the list from before. Nothing can be changed or started until you’re back.'
							: 'Automations show here when you’re back.'}
					</Offline>
				) : (
					problems.map((p) => (
						<CouldNotRead
							key={p.what}
							what={p.what}
							why={p.why}
							readAt={p.readAt ?? undefined}
							now={now}
							onRetry={refetch}
						/>
					))
				)}
				{schedulerUp === false && yours && !offline && (
					<Notice tone="warn" title="Automations are stopped" actions={openAgentOps || undefined}>
						The scheduler isn’t running, so nothing of yours starts by itself, and Run now won’t
						work. Start the Agent ops scheduler on{' '}
						{isRemoteWebSession() ? 'the server' : 'this computer'}.
					</Notice>
				)}
				{state === 'loading' && !offline && <Reading what="your automations" />}
				{state !== 'loading' && rows.length > 0 && (
					<input
						type="search"
						aria-label="Find an automation"
						placeholder="Find an automation"
						className={cn(FIELD, 'h-8')}
						value={find}
						onChange={(e) => setFind(e.target.value)}
					/>
				)}
				{state === 'ready' && rows.length === 0 && problems.length === 0 && (
					<Empty
						title="Nothing scheduled"
						action={
							!newReason && (
								<PanelButton kind="outline" onClick={() => setForm({ row: null })}>
									New automation
								</PanelButton>
							)
						}
					>
						An automation runs an agent or a command on a clock, whether or not you are watching.
					</Empty>
				)}
				{rows.length > 0 && found.length === 0 && (
					<Empty
						title={`Nothing matches “${find.trim()}”`}
						action={
							<PanelButton kind="outline" onClick={() => setFind('')}>
								Clear search
							</PanelButton>
						}
					>
						Looked at {rows.length} automations.
					</Empty>
				)}
				{GROUPS.map(([group, title]) => {
					const list = found.filter((r) => groupOf(r) === group);
					if (list.length === 0) return null;
					list.sort((a, b) => (a.nextRunAtMs ?? Infinity) - (b.nextRunAtMs ?? Infinity));
					return (
						<Group
							key={group}
							id={group}
							title={title}
							aside={group === 'package' ? 'Change these in the package' : list.length}
						>
							{list.map((r) => (
								<ItemRow
									key={r.id}
									id={r.id}
									mark={markOf(r)}
									title={r.name}
									detail={
										r.source === 'agent-ops'
											? `${whenText(r)}. ${lastRunText(r)}`
											: `${whenText(r)}, from ${r.from}`
									}
									problem={actions.problemOf(r.id)}
									aside={asideOf(r, now)}
									selected={r.id === row?.id}
									onOpen={() => setPicked(r.id)}
									action={
										r.paused ? (
											<PanelButton
												kind="outline"
												aria-label={`Resume ${r.name}`}
												aria-disabled={mayNot('agent_ops_set_enabled') !== null}
												title={mayNot('agent_ops_set_enabled') ?? undefined}
												disabled={actions.doing(r.id) !== null}
												onClick={() => !mayNot('agent_ops_set_enabled') && actions.pause(r)}
											>
												Resume
											</PanelButton>
										) : (
											r.job && (
												<RunButton
													row={r}
													actions={actions}
													reason={mayNot('agent_ops_run_now') ?? r.runNowDisabledReason}
													kind={group === 'failed' ? 'outline' : 'quiet'}
												/>
											)
										)
									}
								/>
							))}
						</Group>
					);
				})}
				<RecentRuns />
			</ListPage>
			{form && (
				<AutomationForm
					key={form.row?.id ?? 'new'}
					job={form.row?.job ?? null}
					onClose={() => setForm(null)}
				/>
			)}
		</>
	);
}
