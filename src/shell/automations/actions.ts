// Run now, Pause and Delete, for one of your own schedules.

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { agentOpsDeleteJob, agentOpsRunNow, agentOpsSetEnabled } from '@/lib/tauri-cmd';
import { toast } from '@/lib/toast';
import { confirm } from '@/lib/transport/dialog-shim';
import { honestRpcError } from '@/lib/transport/unavailable';
import type { AutomationRow } from './types';
import { AGENT_OPS_JOBS_QUERY_KEY } from './use-automations';

type Answer = { ok: boolean; code?: string; error?: string } | null;

/** The host resolves a refusal instead of throwing it. */
export async function settled(call: Promise<unknown>): Promise<void> {
	const answer = (await call) as Answer;
	if (answer && answer.ok === false) {
		throw new Error(
			answer.code === 'daemon_down'
				? 'The scheduler isn’t running.'
				: (answer.error ?? answer.code ?? 'No reason given.')
		);
	}
}

export type Doing = 'run' | 'pause' | 'delete';

export interface AutomationActions {
	run: (r: AutomationRow) => void;
	/** Pause, or resume a paused one. */
	pause: (r: AutomationRow) => void;
	remove: (r: AutomationRow) => Promise<void>;
	doing: (id: string) => Doing | null;
	problemOf: (id: string) => string | null;
}

export function useAutomationActions(): AutomationActions {
	const qc = useQueryClient();
	const [running, setRunning] = useState<Record<string, Doing>>({});
	const [problems, setProblems] = useState<Record<string, string>>({});

	const go = async (
		r: AutomationRow,
		doing: Doing,
		couldnt: string,
		call: () => Promise<unknown>
	) => {
		setProblems(({ [r.id]: _, ...rest }) => rest);
		setRunning((s) => ({ ...s, [r.id]: doing }));
		try {
			await settled(call());
			return true;
		} catch (e) {
			setProblems((p) => ({ ...p, [r.id]: `${couldnt}. ${honestRpcError(e)}` }));
			return false;
		} finally {
			setRunning(({ [r.id]: _, ...rest }) => rest);
			void qc.invalidateQueries({ queryKey: AGENT_OPS_JOBS_QUERY_KEY });
			void qc.invalidateQueries({ queryKey: ['automations', 'last-run', r.job?.id] });
		}
	};

	return {
		run: (r) => {
			const { job } = r;
			if (!job) return;
			void go(r, 'run', 'Couldn’t start it', () => agentOpsRunNow(job.id)).then((ok) => {
				if (ok) toast({ label: `Started ${r.name}. Its result shows here when it ends.` });
			});
		},
		pause: (r) => {
			const { job } = r;
			if (!job) return;
			void go(r, 'pause', `Couldn’t ${r.paused ? 'resume' : 'pause'} it`, () =>
				agentOpsSetEnabled(job.id, r.paused)
			);
		},
		remove: async (r) => {
			const { job } = r;
			if (!job) return;
			const sure = await confirm(
				`Delete the automation “${r.name}”? It won’t run again. This can’t be undone.`,
				{ title: 'Delete automation', kind: 'warning', okLabel: 'Delete', cancelLabel: 'Keep it' }
			);
			if (sure) await go(r, 'delete', 'Couldn’t delete it', () => agentOpsDeleteJob(job.id));
		},
		doing: (id) => running[id] ?? null,
		problemOf: (id) => problems[id] ?? null,
	};
}
