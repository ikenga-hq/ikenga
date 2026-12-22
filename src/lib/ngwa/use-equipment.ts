// The Installed rows, from everything that knows something about an installed
// thing: the snapshot, the install check, stopped actions and newer versions.
// Mounted by the page and by the sidebar; they share the queries underneath.

import type { AgentOpsListJobsResult, AgentOpsRawJob } from '@ikenga/contract';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { pkgHealthQueryKey } from '@/lib/ngwa/broken-pkgs';
import {
	attentionSummary,
	buildEquipment,
	type EquipRow,
	hasUpdate,
	isPackageProblem,
	needsAttention,
} from '@/lib/ngwa/equipment';
import { useKeptCopies } from '@/lib/ngwa/kept-copies';
import { useNgwaSnapshot } from '@/lib/ngwa/use-ngwa-snapshot';
import { useStoreRows } from '@/lib/ngwa/use-store-rows';
import { useShellStore } from '@/lib/shell/shell-store';
import {
	agentOpsListJobs,
	pkgHealthScan,
	pkgKernelStatus,
	pkgPermissionViolationsList,
} from '@/lib/tauri-cmd';

/** Background services, and failed scheduled jobs: read by System check and
 *  counted beside it in the sidebar. */
export const kernelQueryKey = ['pkg-kernel-status'] as const;
export const jobsQueryKey = ['agent-ops', 'jobs'] as const;

export const violationsQueryKey = ['pkg', 'violations-audit'] as const;
/** The composed list, for `iyke query-cache` (its parts are also readable
 *  without a window: `/iyke/ngwa/snapshot`, `/iyke/pkg/health/scan`). */
export const attentionQueryKey = ['ngwa', 'attention'] as const;

export interface SidecarEntry {
	pkg_id: string;
	state: string;
	pid: number | null;
	uptime_s: number | null;
	restarts: number;
	last_crash_unix_ms: number | null;
	last_err: string | null;
}

/** An answer that isn't a list is a failed check, not an empty one: nothing
 *  may read it as "nothing is wrong". */
async function list<T>(ask: Promise<T[]>): Promise<T[]> {
	const got = await ask;
	if (!Array.isArray(got)) throw new Error('It gave no answer');
	return got;
}
export const readInstallIssues = () => list(pkgHealthScan());
export const readStopped = () => list(pkgPermissionViolationsList(undefined, 200));

/** It ran and gave up, or never came up. */
export const serviceStopped = (s: Pick<SidecarEntry, 'state'>): boolean =>
	['crashed', 'blocked', 'parked'].includes(s.state);

export function jobFailed(j: AgentOpsRawJob): boolean {
	const s = j.state;
	if (!j.enabled || !s) return false;
	return s.consecutiveErrors > 0 || /^(fail|error|timeout)/i.test(s.lastStatus ?? '');
}

/** What System check looks at besides the snapshot. */
export function useChecks() {
	const installs = useQuery({ queryKey: pkgHealthQueryKey, queryFn: readInstallIssues, retry: false });
	const kernel = useQuery({ queryKey: kernelQueryKey, queryFn: pkgKernelStatus, retry: false });
	const jobs = useQuery({
		queryKey: jobsQueryKey,
		queryFn: async () => {
			const r = (await agentOpsListJobs()) as AgentOpsListJobsResult;
			if (!r || typeof r !== 'object') throw new Error('It gave no answer');
			if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
			return r;
		},
		retry: false,
	});
	const reg = kernel.data?.registries?.sidecar_supervisor as { entries?: unknown } | undefined;
	const services = Array.isArray(reg?.entries) ? (reg.entries as SidecarEntry[]) : [];
	const broken = (installs.data ?? []).filter(isPackageProblem);
	const stopped = services.filter(serviceStopped);
	const failed = (jobs.data?.jobs ?? []).filter(jobFailed);
	return {
		installs,
		kernel,
		jobs,
		services,
		broken,
		stopped,
		failed,
		/** Undefined until the packages have been looked at. */
		count: installs.data ? broken.length + stopped.length + failed.length : undefined,
	};
}

export function useEquipment() {
	const qc = useQueryClient();
	const snap = useNgwaSnapshot();
	const issues = useQuery({ queryKey: pkgHealthQueryKey, queryFn: readInstallIssues, retry: false });
	const violations = useQuery({
		queryKey: violationsQueryKey,
		queryFn: readStopped,
		retry: false,
	});
	const kept = useKeptCopies((s) => s.kept);
	const projects = useShellStore((s) => s.projects);
	const activeProjectId = useShellStore((s) => s.activeProjectId);

	// Git and npx copies are only compared with their catalog when there are any.
	const anyRemote = useMemo(
		() =>
			snap.items.some(
				(i) => i.origin.managed && (i.origin.source === 'git' || i.origin.source === 'npx')
			),
		[snap.items]
	);
	const store = useStoreRows(snap.storeCatalog, anyRemote);

	const rows = useMemo<EquipRow[]>(() => {
		const updates = new Map<string, string>();
		for (const p of store.primitives) {
			if (!p.isUpdate) continue;
			for (const it of snap.items) {
				const kind = it.kind === 'tool' ? 'mcp' : it.kind;
				if (kind === p.storeKind && it.name === p.name && it.origin.managed) {
					updates.set(it.id, p.version);
				}
			}
		}
		return buildEquipment({
			items: snap.items,
			issues: issues.data,
			violations: violations.data,
			kept,
			updates,
			activeProjectId,
			projectName: (id) => projects.find((p) => p.id === id)?.display_name || id,
		});
	}, [snap.items, store.primitives, issues.data, violations.data, kept, activeProjectId, projects]);

	const known = !snap.isLoading && !snap.error;
	useEffect(() => {
		if (known) qc.setQueryData(attentionQueryKey, attentionSummary(rows));
	}, [qc, rows, known]);

	const counts = useMemo(
		() => ({
			attention: rows.filter(needsAttention).length,
			updates: rows.filter(hasUpdate).length,
		}),
		[rows]
	);

	return {
		...snap,
		rows,
		counts,
		/** False while reading, or when it couldn't be read: show no count. */
		known,
		/** What couldn't be checked, so "nothing is wrong" isn't claimed. */
		checkErrors: [
			issues.error ? 'whether each package runs' : null,
			violations.error ? 'which actions were stopped' : null,
		].filter((x): x is string => x !== null),
	};
}
