// Automations: the one read of them, for Home, the sidebar and the page. It
// joins your own schedules (agent-ops' jobs file), the packages' schedules and
// their workflows. A part that can't be read is named; the others still show.

import type { AgentOpsListJobsResult, AgentOpsRawJob } from '@ikenga/contract';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import {
	agentOpsListJobs,
	type PkgKernelStatus,
	pkgKernelStatus,
	pkgPreviewManifest,
} from '@/lib/tauri-cmd';
import { honestRpcError } from '@/lib/transport/unavailable';
import { workflowGraphsFromManifest } from '@/shell/ngwa/use-pkg-workflow-graphs';
import { cronToWordsDialect, dialectOf } from './cron-words';
import type { AutomationRow } from './types';

/** Shared with Ngwa's system check, which reads the same answer. */
export const AGENT_OPS_JOBS_QUERY_KEY = ['agent-ops', 'jobs'] as const;
export const AGENT_OPS_PKG_ID = 'com.ikenga.agent-ops';
export const AGENT_OPS_JOBS_FILE = '~/.atelier/skill-agent-ops/jobs.json';

const SCHEDULER_DOWN = 'The scheduler isn’t running, and it is what runs them.';

type JobsOk = Extract<AgentOpsListJobsResult, { ok: true }>;

/** `null` only from a host with no answer at all: nothing scheduled there. */
export async function readJobs(): Promise<JobsOk | null> {
	const result = (await agentOpsListJobs()) as AgentOpsListJobsResult | null;
	if (result && !result.ok) throw new Error(result.error);
	return result;
}

function jobRow(j: AgentOpsRawJob, up: boolean): AutomationRow {
	return {
		id: `agent-ops:${j.id}`,
		source: 'agent-ops',
		name: j.label || j.id,
		cronWords: cronToWordsDialect(j.schedule, j.schedule_dialect),
		cronExpr: j.schedule,
		timezone: j.timezone,
		does: j.mode === 'script' ? 'Runs a command' : 'Runs an agent',
		command: j.command,
		engine: j.model ?? j.agent ?? null,
		lastStatus: j.state?.lastStatus ?? null,
		lastRunAtMs: j.state?.lastRunAtMs ?? null,
		nextRunAtMs: j.state?.nextRunAtMs ?? null,
		lastDurationMs: j.state?.lastDurationMs ?? null,
		paused: !j.enabled,
		filePath: AGENT_OPS_JOBS_FILE,
		from: null,
		runNowDisabledReason: up ? null : SCHEDULER_DOWN,
		job: j,
	};
}

const PACKAGE_PART = {
	engine: null,
	lastStatus: null,
	lastRunAtMs: null,
	nextRunAtMs: null,
	lastDurationMs: null,
	paused: false,
	runNowDisabledReason: 'A package decides when this runs.',
	job: null,
} as const;

function packageSchedules(status: PkgKernelStatus): AutomationRow[] {
	const reg = status.registries?.cron as
		| { entries?: { pkg_id: string; cron_id: string; expr: string; handler: string }[] }
		| undefined;
	return (reg?.entries ?? []).map((c) => {
		const pkg = status.installed.find((p) => p.id === c.pkg_id);
		return {
			...PACKAGE_PART,
			id: `manifest-cron:${c.pkg_id}:${c.cron_id}`,
			source: 'manifest-cron',
			name: c.cron_id,
			cronWords: cronToWordsDialect(c.expr, dialectOf(c.expr)),
			cronExpr: c.expr,
			// The app's own scheduler (`pkg/registries/cron.rs`) counts in UTC.
			timezone: 'UTC',
			does: 'Runs part of a package',
			command: c.handler,
			filePath: `${pkg?.install_path ?? c.pkg_id}/manifest.json`,
			from: c.pkg_id,
		};
	});
}

async function packageWorkflows(
	status: PkgKernelStatus
): Promise<{ rows: AutomationRow[]; unreadable: string[] }> {
	const unreadable: string[] = [];
	const perPkg = await Promise.all(
		status.installed
			.filter((p) => p.enabled && p.install_path)
			.map(async (pkg) => {
				const file = `${pkg.install_path}/manifest.json`;
				try {
					const manifest = await pkgPreviewManifest(pkg.install_path);
					const { workflows } = manifest as { workflows?: unknown };
					return workflowGraphsFromManifest(pkg.id, file, workflows).map((graph): AutomationRow => {
						const steps = graph.nodes.filter((n) => n.kind === 'step').length;
						return {
							...PACKAGE_PART,
							id: `workflow:${graph.id}`,
							source: 'workflow',
							name: graph.title,
							cronWords: null,
							cronExpr: null,
							timezone: 'UTC',
							does: `Runs a workflow, ${steps} step${steps === 1 ? '' : 's'}`,
							command: graph.id,
							filePath: graph.source_path ?? file,
							from: pkg.id,
						};
					});
				} catch {
					unreadable.push(pkg.id);
					return [];
				}
			})
	);
	return { rows: perPkg.flat(), unreadable };
}

export interface AutomationsProblem {
	part: 'yours' | 'packages' | 'workflows';
	/** "Couldn't read your schedules". */
	what: string;
	why: string;
	/** Old rows are still up. */
	readAt: number | null;
}

export interface UseAutomationsResult {
	rows: AutomationRow[];
	/** `failed` when nothing at all could be read. */
	state: 'loading' | 'failed' | 'ready';
	problems: AutomationsProblem[];
	/** `false`: yours are read, and nothing is there to start them. */
	schedulerUp: boolean | null;
	/** The Agent ops package's page, when it is installed. */
	agentOpsPkgPath: string | null;
	refetch: () => void;
}

const why = (e: unknown) => honestRpcError(e);
const NO_WORKFLOWS = { rows: [] as AutomationRow[], unreadable: [] as string[] };

export function useAutomations(): UseAutomationsResult {
	const kernel = useQuery({
		queryKey: ['pkg-kernel-status'] as const,
		queryFn: pkgKernelStatus,
		retry: false,
	});
	const jobs = useQuery({
		queryKey: AGENT_OPS_JOBS_QUERY_KEY,
		queryFn: readJobs,
		retry: false,
		// The scheduler writes its file and tells nobody.
		refetchInterval: 30_000,
	});
	const workflows = useQuery({
		queryKey: ['automations', 'workflows', kernel.dataUpdatedAt] as const,
		queryFn: () => packageWorkflows(kernel.data as PkgKernelStatus),
		enabled: !!kernel.data,
		retry: false,
		placeholderData: (prev) => prev,
	});

	const rows = useMemo(() => {
		const yours = (jobs.data?.jobs ?? []).map((j) => jobRow(j, jobs.data?.daemon_up ?? false));
		if (!kernel.data) return yours;
		return [...yours, ...packageSchedules(kernel.data), ...(workflows.data ?? NO_WORKFLOWS).rows];
	}, [kernel.data, jobs.data, workflows.data]);

	const problems = useMemo(() => {
		const out: AutomationsProblem[] = [];
		if (jobs.isError) {
			out.push({
				part: 'yours',
				what: 'Couldn’t read your schedules',
				why: why(jobs.error),
				readAt: jobs.data ? jobs.dataUpdatedAt : null,
			});
		}
		if (kernel.isError) {
			out.push({
				part: 'packages',
				what: 'Couldn’t read what packages schedule',
				why: why(kernel.error),
				readAt: kernel.data ? kernel.dataUpdatedAt : null,
			});
		}
		const { unreadable } = workflows.data ?? NO_WORKFLOWS;
		if (unreadable.length > 0) {
			out.push({
				part: 'workflows',
				what: `Couldn’t read the workflows of ${unreadable.length === 1 ? 'a package' : `${unreadable.length} packages`}`,
				why: unreadable.join(', '),
				readAt: null,
			});
		}
		return out;
	}, [jobs, kernel, workflows.data]);

	const agentOpsPkgPath = useMemo(() => {
		const on = kernel.data?.installed.some((p) => p.id === AGENT_OPS_PKG_ID && p.enabled);
		const reg = kernel.data?.registries?.ui_routes as
			| { entries?: { pkg_id: string }[] }
			| undefined;
		return on && reg?.entries?.some((e) => e.pkg_id === AGENT_OPS_PKG_ID)
			? `/pkg/${AGENT_OPS_PKG_ID}/`
			: null;
	}, [kernel.data]);

	const reading = kernel.isPending || jobs.isPending || (kernel.isSuccess && workflows.isPending);
	return {
		rows,
		state:
			kernel.isError && jobs.isError && !kernel.data && !jobs.data
				? 'failed'
				: reading
					? 'loading'
					: 'ready',
		problems,
		schedulerUp: jobs.data ? jobs.data.daemon_up : null,
		agentOpsPkgPath,
		refetch: () => {
			void kernel.refetch();
			void jobs.refetch();
			if (kernel.data) void workflows.refetch();
		},
	};
}
