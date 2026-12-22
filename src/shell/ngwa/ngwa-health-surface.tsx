// System check: what is broken, what Ikenga stopped, and everything else that
// was looked at and is fine.
//
// A package's problem is on the package too; here they are all together, with
// the things no single package owns: background services, scheduled jobs,
// engines, signatures and leftovers. Each place is read on its own and shown
// as soon as it answers. One that failed says so and is never counted as
// fine; one this server doesn't have is named as that, not as a failure.

import type {
	AgentOpsRawJob,
	AgentOpsRunNowResult,
	NgwaItem,
	NgwaSnapshot,
} from '@ikenga/contract';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronRight, ShieldAlert, X } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { cn } from '@/components/ui/utils';
import { agentUnavailableText } from '@/lib/agent-unavailable';
import { mayMeasureConnection } from '@/lib/connection/rtt-monitor';
import { pkgHealthQueryKey } from '@/lib/ngwa/broken-pkgs';
import { isPackageProblem, issueWords, stoppedText } from '@/lib/ngwa/equipment';
import { serverLimits } from '@/lib/ngwa/server-limits';
import {
	jobFailed,
	jobsQueryKey,
	kernelQueryKey,
	type SidecarEntry,
	serviceStopped,
	useChecks,
	violationsQueryKey,
} from '@/lib/ngwa/use-equipment';
import {
	type AgentOpsTailRunResult,
	agentOpsRunNow,
	agentOpsTailRun,
	detectAgent,
	type EngineId,
	isRecordsUnavailableIssue,
	isRemoteWebSession,
	type PkgHealthIssue,
	type PkgKernelStatus,
	type PkgPermissionViolation,
	pkgPermissionViolationsList,
} from '@/lib/tauri-cmd';
import { NOT_AVAILABLE_ON_SERVER_LABEL } from '@/lib/transport/unavailable';
import { ConnectionPanel } from '@/shell/connection/connection-panel';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { plural } from './install-checks';
import { NgwaPage, Note } from './ngwa-page';
import { ENGINE_IDS, errText, installedEngines } from './ngwa-scope-model';
import { engineName, sourceWord } from './ngwa-scope-ops';
import { NgwaServerLimits } from './ngwa-server-limits';
import type { ProblemActions } from './use-problem-actions';
import './ngwa.css';

/** `data` moved to Settings, under Storage and backup; the route sends it on. */
export type HealthSection =
	| 'connection'
	| 'violations'
	| 'sidecars'
	| 'cron'
	| 'trust'
	| 'engines';

export const HEALTH_KEYS = {
	violations: violationsQueryKey,
	installs: pkgHealthQueryKey,
	kernel: kernelQueryKey,
	agentOps: jobsQueryKey,
	orphans: ['data', 'health'] as const,
	backups: ['backups', 'list'] as const,
	probe: (id: string) => ['ngwa', 'engine-probe', id] as const,
};

/** The agent id `detectAgent` understands for each engine. */
const PROBE_ID: Record<EngineId, string> = {
	claude: 'claude-code',
	codex: 'codex',
	gemini: 'gemini',
};

export interface NgwaHealthSurfaceProps {
	items: NgwaItem[];
	snapshot: Pick<NgwaSnapshot, 'as_of_ms' | 'sources'> | null;
	isLoading?: boolean;
	error?: Error | null;
	unreadableSources?: Array<{ source: string; error: string | null; unavailable?: boolean }>;
	section?: HealthSection;
	fix: ProblemActions;
	/** Open a package's page, at a section. */
	onOpenItem: (id: string, tab?: string) => void;
	onOpenStore: () => void;
	onOpenStorage: () => void;
	/** Admin browser sessions: open the Server card (Settings › About). */
	onOpenServer?: () => void;
	/** Read what is installed again. */
	onRecheck?: () => void;
	now?: () => number;
}

export function fmtBytes(n: number | null): string {
	if (n === null) return 'absent';
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** "02:04" today, "3 December, 02:04" before. `—` when there is no time. */
export function when(ms: number | null | undefined, now: number): string {
	if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
	const d = new Date(ms);
	const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
	return d.toDateString() === new Date(now).toDateString()
		? time
		: `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'long' })}, ${time}`;
}

interface PkgCronEntry {
	pkg_id: string;
	cron_id: string;
	expr: string;
	handler: string;
}

/** One part of the kernel's report. `absent`: this server doesn't have it. */
type Part<T> = { rows: T[] } | { error: string } | { absent: true };

function readPart<T>(status: PkgKernelStatus | undefined, name: string): Part<T> | null {
	if (!status) return null;
	const reg = status.registries?.[name] as Record<string, unknown> | undefined;
	if (!reg || typeof reg !== 'object') {
		// The daemon's report lists only what it runs.
		return isRemoteWebSession() ? { absent: true } : { error: `no ${name} in the report` };
	}
	if (typeof reg.error === 'string') return { error: reg.error };
	if (!Array.isArray(reg.entries)) return { error: `${name} has no entries array` };
	return { rows: reg.entries as T[] };
}

export function NgwaHealthSurface({
	items,
	snapshot,
	isLoading = false,
	error = null,
	unreadableSources = [],
	section,
	fix,
	onOpenItem,
	onOpenStore,
	onOpenStorage,
	onOpenServer,
	onRecheck,
	now = Date.now,
}: NgwaHealthSurfaceProps) {
	const qc = useQueryClient();
	const [log, setLog] = useState<string | null>(null);
	const [runMsg, setRunMsg] = useState<Record<string, { bad: boolean; text: string }>>({});
	const [openRows, setOpenRows] = useState<ReadonlySet<string>>(
		() => new Set(section && section !== 'violations' ? [section] : [])
	);

	const stoppedQ = useQuery({
		queryKey: HEALTH_KEYS.violations,
		queryFn: () => pkgPermissionViolationsList(undefined, 200),
		retry: false,
	});
	const checks = useChecks();
	const { installs: installsQ, kernel: kernelQ, jobs: jobsQ } = checks;
	const probes = useQueries({
		queries: ENGINE_IDS.map((e) => ({
			queryKey: HEALTH_KEYS.probe(PROBE_ID[e]),
			queryFn: () => detectAgent(PROBE_ID[e]),
			staleTime: 5 * 60_000,
			retry: false,
		})),
	});
	const tail = useMutation<AgentOpsTailRunResult, Error, string>({
		mutationFn: (id) => agentOpsTailRun(id, 0),
	});

	// ── What each place said ──
	const t = now();
	const nameOf = (id: string) => {
		const it = items.find((i) => i.id === id);
		return it ? it.display_name || it.name : id;
	};
	const scan: PkgHealthIssue[] = installsQ.data ?? [];
	// One row that says the server doesn't check installs: about the check, not
	// a finding.
	const notChecked = scan.find((r) => isRecordsUnavailableIssue(r.issue)) ?? null;
	const found = scan.filter((r) => !isRecordsUnavailableIssue(r.issue));
	const { broken, stopped: stoppedServices, failed: failedJobs } = checks;
	const leftovers = found.filter((r) => !isPackageProblem(r));
	const services = readPart<SidecarEntry>(kernelQ.data, 'sidecar_supervisor');
	const pkgJobs = readPart<PkgCronEntry>(kernelQ.data, 'cron');
	const serviceRows = services && 'rows' in services ? services.rows : [];
	const jobs: AgentOpsRawJob[] = jobsQ.data?.jobs ?? [];
	const daemonUp = jobsQ.data?.daemon_up === true;
	const stoppedBy = new Map<string, PkgPermissionViolation[]>();
	for (const v of stoppedQ.data ?? []) {
		stoppedBy.set(v.pkg_id, [...(stoppedBy.get(v.pkg_id) ?? []), v]);
	}

	const trustGone = unreadableSources.find((s) => s.source === 'trust' && s.unavailable);
	const trustFailed = unreadableSources.filter(
		(s) => !s.unavailable && ['trust', 'kernel', 'oba', 'engine_config'].includes(s.source)
	);
	const unsigned = items.filter(
		(i) => i.trust.signed === false && i.trust.state !== 'needs_approval'
	);
	const engines = installedEngines(items);

	// ── The six places, and how they are doing ──
	const places = [
		{ id: 'packages', name: 'packages', q: installsQ },
		{ id: 'stopped', name: 'stopped actions', q: stoppedQ },
		{ id: 'services', name: 'services', q: kernelQ },
		{ id: 'jobs', name: 'scheduled jobs', q: jobsQ },
		{
			id: 'engines',
			name: 'engines',
			q: {
				isLoading: probes.some((p) => p.isLoading),
				error: probes.find((p) => p.error)?.error ?? null,
			},
		},
		{ id: 'signatures', name: 'signatures', q: { isLoading, error } },
	];
	const waiting = places.filter((p) => p.q.isLoading);
	const unanswered = places
		.filter((p) => !p.q.isLoading && p.q.error)
		.map((p) => ({ name: p.name, why: errText(p.q.error) }));
	if (services && 'error' in services) unanswered.push({ name: 'services', why: `The report was incomplete (${services.error}).` });
	const answered = places.length - unanswered.length;
	// Parts of what is installed that failed to read, each by name.
	const unreadParts = unreadableSources.filter((s) => !s.unavailable);
	const nBroken = checks.count ?? 0;
	const nStopped = stoppedQ.data?.length ?? 0;

	const title =
		waiting.length > 0
			? `Checking, ${places.length - waiting.length} of ${places.length} done`
			: nBroken > 0
				? `${nBroken} ${nBroken === 1 ? 'thing is' : 'things are'} broken`
				: unanswered.length > 0 || unreadParts.length > 0
					? 'Some of it couldn’t be checked'
					: 'Nothing is broken';
	const subtitle =
		waiting.length > 0
			? `Still looking at ${waiting.map((w) => w.name).join(', ')}. The first check after a start can take 2 minutes. You can leave this page.`
			: [
					nStopped > 0
						? `${plural(nStopped, 'action')} ${nStopped === 1 ? 'was' : 'were'} stopped.`
						: null,
					unanswered.length > 0
						? `${answered} of ${places.length} places answered.`
						: `All ${places.length} places we look answered${snapshot ? `, at ${when(snapshot.as_of_ms, t)}` : ''}.`,
				]
					.filter(Boolean)
					.join(' ');

	const recheck = () => {
		for (const queryKey of [
			HEALTH_KEYS.violations,
			HEALTH_KEYS.installs,
			HEALTH_KEYS.kernel,
			HEALTH_KEYS.agentOps,
			['ngwa', 'engine-probe'],
		]) {
			void qc.invalidateQueries({ queryKey });
		}
		onRecheck?.();
	};

	// ── ?section= opens that row and moves there ──
	const refs = useRef<Partial<Record<string, HTMLElement | null>>>({});
	useEffect(() => {
		if (!section) return;
		if (section !== 'violations') setOpenRows((o) => new Set([...o, section]));
		const el = refs.current[section];
		el?.scrollIntoView?.({ block: 'start' });
		el?.focus({ preventScroll: true });
	}, [section]);
	const at = (id: string) => ({
		ref: (el: HTMLElement | null) => {
			refs.current[id] = el;
		},
		tabIndex: -1,
		'data-panel': id,
	});

	async function runNow(id: string) {
		let msg: { bad: boolean; text: string };
		try {
			const r = (await agentOpsRunNow(id)) as AgentOpsRunNowResult;
			msg = r.ok ? { bad: false, text: 'Started' } : { bad: true, text: `Didn’t start: ${r.error}` };
		} catch (e) {
			msg = { bad: true, text: `Didn’t start: ${errText(e)}` };
		}
		setRunMsg((m) => ({ ...m, [id]: msg }));
		void qc.invalidateQueries({ queryKey: HEALTH_KEYS.agentOps });
	}
	const jobButtons = (j: AgentOpsRawJob) => (
		<>
			<PanelButton
				kind="quiet"
				data-logs={j.id}
				aria-expanded={log === j.id}
				onClick={() => {
					if (log === j.id) return setLog(null);
					setLog(j.id);
					tail.mutate(j.id);
				}}
			>
				{log === j.id ? 'Close log' : 'Open log'}
			</PanelButton>
			<PanelButton
				kind="outline"
				data-runnow={j.id}
				disabled={!daemonUp}
				title={daemonUp ? undefined : 'What runs scheduled jobs isn’t running'}
				onClick={() => void runNow(j.id)}
			>
				Run {jobFailed(j) ? 'again' : 'now'}
			</PanelButton>
		</>
	);
	const jobExtra = (j: AgentOpsRawJob) => (
		<>
			{runMsg[j.id] && (
				<p
					role="status"
					className={runMsg[j.id]?.bad ? 'text-[var(--danger-text)]' : 'text-muted-foreground'}
				>
					{runMsg[j.id]?.text}
				</p>
			)}
			{log === j.id && (
				<pre
					data-log={j.id}
					className="max-h-64 overflow-auto rounded-[var(--radius-sm)] border border-border bg-[var(--bg-base)] p-3 font-mono text-xs"
				>
					{tail.isPending
						? 'Reading…'
						: tail.error
							? `Couldn’t read the log: ${errText(tail.error)}`
							: !tail.data
								? '—'
								: !tail.data.ok
									? `Couldn’t read the log: ${tail.data.error}`
									: tail.data.mode === 'agent'
										? 'A job an agent does keeps no log here.'
										: tail.data.chunk || 'The last run printed nothing.'}
				</pre>
			)}
		</>
	);

	const removeAll = found.length > 1 && (
		<PanelButton
			kind="quiet"
			data-act="remove-all"
			disabled={fix.desktopOnly !== undefined}
			title={fix.desktopOnly}
			onClick={() => fix.removeAll(found)}
		>
			Remove all…
		</PanelButton>
	);

	const toggle = (id: string) =>
		setOpenRows((o) => {
			const next = new Set(o);
			if (!next.delete(id)) next.add(id);
			return next;
		});

	const engineLine = (e: EngineId, i: number): { short: string; long: string } => {
		const p = probes[i];
		const a = p?.data;
		const n = engineName(e);
		if (p?.isLoading) return { short: '', long: 'Looking for it…' };
		if (p?.error) {
			return { short: `${n} couldn’t be checked.`, long: `Couldn’t check: ${errText(p.error)}` };
		}
		const why = agentUnavailableText(a);
		if (why) return { short: `${n} couldn’t be checked.`, long: `Couldn’t check: ${why}` };
		if (!a) return { short: '', long: 'Not on this computer' };
		if (a.authed === false) return { short: `${n} isn’t signed in.`, long: 'Not signed in' };
		return {
			short: `${n}${a.version ? ` ${a.version}` : ''} ready.`,
			long: a.authed === null ? 'Found. We can’t tell if it is signed in.' : 'Found and signed in',
		};
	};

	const fine: FineRow[] = [
		...(mayMeasureConnection()
			? [
					{
						id: 'connection',
						name: 'Connection',
						says: 'How far this browser is from the server',
						body: <ConnectionPanel onOpenServer={onOpenServer} />,
					},
				]
			: []),
		{
			id: 'sidecars',
			name: 'Services',
			says: kernelQ.isLoading
				? 'Still looking'
				: kernelQ.error || (services && 'error' in services)
					? 'Couldn’t be read'
					: services && 'absent' in services
						? NOT_AVAILABLE_ON_SERVER_LABEL
						: serviceRows.length === 0
							? 'None'
							: `${serviceRows.length - stoppedServices.length} of ${serviceRows.length} running`,
			body:
				services && 'absent' in services ? (
					<p data-unavailable="sidecars">
						This server doesn’t run packages’ background services, so there is nothing to check.
					</p>
				) : serviceRows.length === 0 ? (
					<p>{kernelQ.error ? errText(kernelQ.error) : 'No package has a background service.'}</p>
				) : (
					serviceRows.map((s) => (
						<Line
							key={s.pkg_id}
							data-sidecar={s.pkg_id}
							title={nameOf(s.pkg_id)}
							detail={[
								serviceStopped(s) ? 'stopped' : s.state,
								s.restarts > 0 ? `started again ${s.restarts} times` : 'not restarted',
								s.last_crash_unix_ms ? `last stopped ${when(s.last_crash_unix_ms, t)}` : null,
								s.pid ? `process ${s.pid}` : null,
							]
								.filter(Boolean)
								.join(', ')}
						/>
					))
				),
		},
		{
			id: 'cron',
			name: 'Scheduled jobs',
			says: jobsQ.isLoading
				? 'Still looking'
				: jobsQ.error
					? 'Couldn’t be read'
					: jobs.length === 0
						? 'None'
						: !daemonUp
							? 'What runs them isn’t running'
							: failedJobs.length > 0
								? jobs.length > failedJobs.length
									? `${failedJobs.length} failed, ${jobs.length - failedJobs.length} on time`
									: `${failedJobs.length} failed`
								: `${jobs.length} on time`,
			body: (
				<>
					{jobsQ.data && (
						<p data-daemon>
							{daemonUp
								? 'What runs these jobs is running.'
								: 'What runs these jobs isn’t running, so none of them will start.'}
						</p>
					)}
					{jobsQ.error && <p>{errText(jobsQ.error)}</p>}
					{jobs.map((j) => (
						<div key={j.id} data-job={j.id}>
							<Line
								title={j.label || j.id}
								detail={`${j.schedule} (${j.timezone}), last ${when(j.state?.lastRunAtMs, t)}${
									j.enabled ? `, next ${when(j.state?.nextRunAtMs, t)}` : ', turned off'
								}`}
								actions={jobFailed(j) ? null : jobButtons(j)}
							/>
							{!jobFailed(j) && jobExtra(j)}
						</div>
					))}
					{pkgJobs && 'rows' in pkgJobs
						? pkgJobs.rows.map((c) => (
								<Line
									key={`${c.pkg_id}::${c.cron_id}`}
									data-pkgcron={`${c.pkg_id}::${c.cron_id}`}
									title={`${nameOf(c.pkg_id)}, ${c.cron_id}`}
									detail={`${c.expr}. A package’s own job: when it last ran isn’t recorded.`}
								/>
							))
						: pkgJobs && 'absent' in pkgJobs
							? <p data-unavailable="pkgcron">This server doesn’t run packages’ own jobs.</p>
							: pkgJobs && 'error' in pkgJobs && <p>Packages’ own jobs couldn’t be read: {pkgJobs.error}</p>}
				</>
			),
		},
		{
			id: 'engines',
			name: 'Engines',
			says:
				ENGINE_IDS.map((e, i) => engineLine(e, i).short)
					.filter(Boolean)
					.join(' ') || (probes.some((p) => p.isLoading) ? 'Still looking' : 'None found'),
			body: (
				<>
					{ENGINE_IDS.map((e, i) => {
						const a = probes[i]?.data;
						return (
							<Line
								key={e}
								data-engine={e}
								title={`${engineName(e)}${a?.version ? ` ${a.version}` : ''}`}
								detail={
									<>
										<span data-engine-probe>{engineLine(e, i).long}</span>
										{a?.executable_path && `, at ${a.executable_path}`}
										{!isLoading && !error && !engines.has(e) && '. Its package isn’t installed.'}
									</>
								}
								actions={
									!isLoading &&
									!error &&
									!engines.has(e) && (
										<PanelButton kind="quiet" data-act="installengine" onClick={onOpenStore}>
											Get it in the Store
										</PanelButton>
									)
								}
							/>
						);
					})}
				</>
			),
		},
		{
			id: 'trust',
			name: 'Signatures',
			says: isLoading
				? 'Still looking'
				: error
					? 'Couldn’t be read'
					: trustGone
						? NOT_AVAILABLE_ON_SERVER_LABEL
						: trustFailed.length > 0
							? 'Couldn’t all be read'
							: `${items.length - unsigned.length} of ${items.length} signed`,
			body: trustGone ? (
				<p data-unavailable="trust">
					This server doesn’t check signatures. That doesn’t mean anything is unsigned.
				</p>
			) : isLoading || error ? (
				<p>{error ? errText(error) : 'The first check after a start can take 2 minutes.'}</p>
			) : trustFailed.length > 0 ? (
				<p data-unsigned-unknown>
					Not everything could be read, so we don’t know how many are unsigned.
				</p>
			) : (
				<div data-list="unsigned">
					<p>
						{unsigned.length === 0
							? 'Everything that can be signed is.'
							: 'Unsigned means nobody vouches for who wrote it. Skills, agents, commands and hooks can’t be signed, so yours are listed too.'}
					</p>
					{unsigned.map((i) => (
						<Line
							key={i.id}
							title={i.display_name || i.name}
							detail={null}
							actions={
								<PanelButton kind="quiet" onClick={() => onOpenItem(i.id)}>
									Open
								</PanelButton>
							}
						/>
					))}
				</div>
			),
		},
	];
	const allOpen = fine.every((f) => openRows.has(f.id));

	return (
		<NgwaPage
			testId="ngwa-check"
			title={title}
			subtitle={<span data-check-line>{subtitle}</span>}
			actions={
				<PanelButton kind="outline" disabled={waiting.length > 0} onClick={recheck}>
					{waiting.length > 0 ? 'Checking…' : 'Check again'}
				</PanelButton>
			}
		>
			<div className="flex max-w-[1000px] flex-col gap-6 px-6 pb-8">
				{fix.notice && (
					<p
						role="status"
						data-hnotice
						className={cn(
							'rounded-[var(--radius-sm)] border px-3 py-2',
							fix.notice.tone === 'err'
								? 'border-[var(--danger-mark)] bg-[var(--danger-wash)]'
								: 'border-border bg-[var(--bg-surface)]'
						)}
					>
						{fix.notice.text}
					</p>
				)}
				{unanswered.map((u) => (
					<Note
						key={`${u.name}:${u.why}`}
						tone="waiting"
						data-unanswered={u.name}
						title={`Couldn’t check ${u.name}`}
						actions={
							<PanelButton kind="outline" onClick={recheck}>
								Try again
							</PanelButton>
						}
					>
						Problems there won’t show here. {u.why}
					</Note>
				))}
				{unreadParts.map((s) => (
					<Note
						key={s.source}
						tone="waiting"
						data-unread={s.source}
						title={`Couldn’t read all of ${sourceWord(s.source)}`}
						actions={
							<PanelButton kind="outline" onClick={recheck}>
								Try again
							</PanelButton>
						}
					>
						{s.error ?? 'It didn’t say why.'}
					</Note>
				))}
				<NgwaServerLimits limits={serverLimits(unreadableSources)} />
				{notChecked && (
					<p className="text-muted-foreground" data-unavailable="installs">
						This server doesn’t keep a record of installed packages, so only their folder was looked at.
					</p>
				)}

				{nBroken > 0 && (
					<Block
						title="Broken"
						aside={
							broken.length > 0 && removeAll
						}
					>
						{broken.map((r) => (
							<Trouble
								key={`${r.id}:${r.issue.kind}`}
								data-install={r.id}
								title={`${nameOf(r.id)} doesn’t run`}
								detail={
									<>
										{issueWords(r).text}. <Why text={r.detail} />
									</>
								}
								actions={
									<>
										<PanelButton
											kind="quiet"
											data-remove={r.id}
											disabled={fix.desktopOnly !== undefined}
											title={fix.desktopOnly}
											onClick={() => fix.remove(r)}
										>
											Remove…
										</PanelButton>
										<PanelButton kind="quiet" data-chi={r.id} onClick={() => fix.handOver(r)}>
											Hand to Chi
										</PanelButton>
										{fix.canReinstall(r) && (
											<PanelButton
												kind="primary"
												data-reinstall={r.id}
												disabled={fix.desktopOnly !== undefined}
												title={fix.desktopOnly}
												onClick={() => fix.reinstall(r.id)}
											>
												Reinstall
											</PanelButton>
										)}
									</>
								}
							/>
						))}
						{stoppedServices.map((s) => (
							<Trouble
								key={s.pkg_id}
								data-stopped-service={s.pkg_id}
								title={`${nameOf(s.pkg_id)}’s service stopped${
									s.last_crash_unix_ms ? ` at ${when(s.last_crash_unix_ms, t)}` : ''
								}`}
								detail={
									<>
										{s.restarts > 0
											? `It was started again ${s.restarts} times and stopped each time.`
											: 'It didn’t start again.'}{' '}
										{s.last_err && <Why text={s.last_err} />}
									</>
								}
								actions={
									<PanelButton
										kind="outline"
										data-restart={s.pkg_id}
										onClick={() => void fix.restart(s.pkg_id, nameOf(s.pkg_id))}
									>
										Start it again
									</PanelButton>
								}
							/>
						))}
						{failedJobs.map((j) => (
							<Trouble
								key={j.id}
								data-failed-job={j.id}
								title={`${j.label || j.id} failed at ${when(j.state?.lastRunAtMs, t)}`}
								detail={
									(j.state?.consecutiveErrors ?? 0) > 1
										? `It has failed ${j.state?.consecutiveErrors} times in a row.`
										: 'The log says why.'
								}
								actions={jobButtons(j)}
								extra={jobExtra(j)}
							/>
						))}
					</Block>
				)}

				{leftovers.length > 0 && (
					<Block title="Left over" aside={broken.length === 0 && removeAll}>
						{leftovers.map((r) => (
							<Trouble
								key={`${r.id}:${r.issue.kind}:${r.install_path}`}
								data-install={r.id}
								mild
								title={r.id}
								detail={
									<>
										{issueWords(r).text}. <Why text={r.detail} />
									</>
								}
								actions={
									<PanelButton
										kind="outline"
										data-remove={r.id}
										disabled={fix.desktopOnly !== undefined}
										title={fix.desktopOnly}
										onClick={() => fix.remove(r)}
									>
										Remove…
									</PanelButton>
								}
							/>
						))}
					</Block>
				)}

				<div {...at('violations')} className="outline-none focus-visible:ring-2 focus-visible:ring-ring">
					{stoppedBy.size > 0 ? (
						<Block title="Stopped by Ikenga">
							{[...stoppedBy].map(([id, vs]) => (
								<Trouble
									key={id}
									data-stopped={id}
									shield
									title={`${nameOf(id)} tried something it may not`}
									detail={
										<>
											{stoppedText(vs)}. Last at {when(Math.max(...vs.map((v) => v.occurred_at)), t)}.
											Nothing got through.
										</>
									}
									actions={
										<>
											<PanelButton
												kind="quiet"
												data-clear={id}
												onClick={() => fix.clearStopped(id, nameOf(id), vs.length)}
											>
												Clear
											</PanelButton>
											<PanelButton
												kind="quiet"
												data-chi={`stopped:${id}`}
												onClick={() => fix.handOverStopped(id, vs)}
											>
												Hand to Chi
											</PanelButton>
											<PanelButton kind="outline" onClick={() => onOpenItem(id, 'permissions')}>
												See its access
											</PanelButton>
										</>
									}
								/>
							))}
						</Block>
					) : (
						stoppedQ.isSuccess && (
							<p className="flex items-center gap-2 text-muted-foreground" data-empty="violations">
								<Check aria-hidden className="h-4 w-4 text-[var(--live-mark)]" />
								No package has tried anything it may not.
							</p>
						)
					)}
				</div>

				<Block
					title="Everything else"
					aside={
						<PanelButton
							kind="outline"
							aria-pressed={allOpen}
							onClick={() => setOpenRows(allOpen ? new Set() : new Set(fine.map((f) => f.id)))}
						>
							{allOpen ? 'Close all' : 'Open all'}
						</PanelButton>
					}
				>
					{fine.map((f) => {
						const open = openRows.has(f.id);
						return (
							<div key={f.id} {...at(f.id)} className="outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
								<button
									type="button"
									aria-expanded={open}
									onClick={() => toggle(f.id)}
									className="flex w-full items-center gap-3 px-4 py-2.5 text-left outline-none hover:bg-[var(--bg-raised)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
								>
									<ChevronRight
										aria-hidden
										className={cn(
											'h-4 w-4 flex-none text-muted-foreground transition-transform motion-reduce:transition-none',
											open && 'rotate-90'
										)}
									/>
									<span className="flex-none font-medium">{f.name}</span>
									<span className="min-w-0 flex-1 text-right text-muted-foreground" data-says>
										{f.says}
									</span>
								</button>
								{open && (
									<div className="flex flex-col gap-2 px-4 pb-4 pl-11 text-muted-foreground">
										{f.body}
									</div>
								)}
							</div>
						);
					})}
				</Block>

				<p className="flex flex-wrap items-center gap-2 text-muted-foreground">
					How much space Ikenga uses, and your backups, are in Settings.
					<PanelButton kind="outline" data-act="storage" onClick={onOpenStorage}>
						Open Storage
					</PanelButton>
				</p>
			</div>
		</NgwaPage>
	);
}

interface FineRow {
	id: string;
	name: string;
	says: string;
	body: ReactNode;
}

function Block({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
	return (
		<section aria-label={title}>
			<div className="flex min-h-8 items-center justify-between gap-2 pb-2">
				<h2 className="text-sm font-semibold">{title}</h2>
				{aside}
			</div>
			<div className="divide-y divide-border-soft overflow-hidden rounded-[var(--radius-lg)] border border-border bg-[var(--bg-surface)]">
				{children}
			</div>
		</section>
	);
}

type DataProps = Record<`data-${string}`, string | undefined>;

function Trouble({
	title,
	detail,
	actions,
	extra,
	mild,
	shield,
	...rest
}: {
	title: string;
	detail: ReactNode;
	actions: ReactNode;
	extra?: ReactNode;
	mild?: boolean;
	shield?: boolean;
} & DataProps) {
	return (
		<div {...rest} className="flex flex-col gap-2 px-4 py-3.5">
			<div className="flex flex-wrap items-start gap-x-4 gap-y-2">
				{shield ? (
					<ShieldAlert aria-hidden className="mt-0.5 h-4 w-4 flex-none text-[var(--achievement-mark)]" />
				) : (
					<X
						aria-hidden
						className={cn(
							'mt-0.5 h-4 w-4 flex-none',
							mild ? 'text-muted-foreground' : 'text-[var(--danger-mark)]'
						)}
					/>
				)}
				<div className="flex min-w-0 flex-1 basis-60 flex-col gap-0.5">
					<h3 className="text-sm font-medium [overflow-wrap:anywhere]">{title}</h3>
					<div className="max-w-[70ch] text-muted-foreground [overflow-wrap:anywhere]">{detail}</div>
				</div>
				<div className="flex flex-wrap items-center gap-2">{actions}</div>
			</div>
			{extra}
		</div>
	);
}

/** What the machine said, word for word, for whoever wants it. */
function Why({ text }: { text: string }) {
	return (
		<details className="inline-block align-top">
			<summary className="cursor-pointer rounded-[var(--radius-xs)] text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">
				Details
			</summary>
			<code className="block pt-1 font-mono text-xs">{text}</code>
		</details>
	);
}

function Line({
	title,
	detail,
	actions,
	...rest
}: { title: string; detail: ReactNode; actions?: ReactNode } & DataProps) {
	return (
		<div {...rest} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-1">
			<div className="flex min-w-0 flex-1 basis-52 flex-col">
				<span className="text-foreground [overflow-wrap:anywhere]">{title}</span>
				{detail && <span className="text-xs [overflow-wrap:anywhere]">{detail}</span>}
			</div>
			{actions && <div className="flex flex-wrap gap-2">{actions}</div>}
		</div>
	);
}
