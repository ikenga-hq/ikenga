// One row shape for the three places an automation is declared.

import type { AgentOpsRawJob } from '@ikenga/contract';

/** `agent-ops`: yours, in its jobs file, run by its scheduler.
 *  `manifest-cron`: a package's schedule; the app runs it while it is open.
 *  `workflow`: a package's workflow, which starts when something asks for it. */
export type AutomationSource = 'agent-ops' | 'manifest-cron' | 'workflow';

export interface AutomationRow {
	/** Stable across reads. */
	id: string;
	source: AutomationSource;
	name: string;
	/** Always derived from `cronExpr`. `null`: it isn't on a clock. */
	cronWords: string | null;
	cronExpr: string | null;
	/** IANA timezone the schedule is in. */
	timezone: string;
	/** What it does: "Runs an agent", "Runs a command". */
	does: string;
	/** The command, instruction or handler, as written. */
	command: string;
	engine: string | null;
	/** The scheduler's own word for the last run; `null` when it never ran or
	 *  nobody records it. */
	lastStatus: string | null;
	lastRunAtMs: number | null;
	nextRunAtMs: number | null;
	lastDurationMs: number | null;
	paused: boolean;
	/** The file it is declared in. */
	filePath: string;
	/** The package it comes from. */
	from: string | null;
	/** Why Run now can't work; `null` when it can. */
	runNowDisabledReason: string | null;
	/** Yours, as stored: only these can be run, paused, edited or deleted. */
	job: AgentOpsRawJob | null;
}
