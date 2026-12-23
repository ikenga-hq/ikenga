// New automation, and editing one of yours. It writes the scheduler's jobs
// file. What you typed is kept if saving fails or the dialog is closed, and a
// save never lands on a job that changed meanwhile, or on another one's id.

import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/components/ui/utils';
import { agentOpsUpsertJob } from '@/lib/tauri-cmd';
import { honestRpcError } from '@/lib/transport/unavailable';
import { forgetText, keepText, keptText } from '@/lib/work-lists/kept-text';
import { personOnly } from '@/lib/person-only';
import { PanelButton } from '@/components/ui/panel-button';
import { Notice } from '@/shell/work-lists/list';
import { FIELD } from '@/shell/work-lists/page';
import { settled } from './actions';
import { cronToWordsDialect, dialectOf, looksLikeCron } from './cron-words';
import type { AutomationRow } from './types';
import { AGENT_OPS_JOBS_FILE, AGENT_OPS_JOBS_QUERY_KEY, readJobs } from './use-automations';

type Job = NonNullable<AutomationRow['job']>;

export interface Draft {
	label: string;
	schedule: string;
	timezone: string;
	mode: 'agent' | 'script';
	command: string;
	model: string;
}

const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;

const draftOf = (job: Job | null): Draft =>
	job
		? {
				label: job.label || job.id,
				schedule: job.schedule,
				timezone: job.timezone,
				mode: job.mode,
				command: job.command,
				model: job.model ?? '',
			}
		: { label: '', schedule: '0 9 * * *', timezone: HERE, mode: 'agent', command: '', model: '' };

const same = (a: Draft, b: Draft) =>
	(Object.keys(a) as (keyof Draft)[]).every((k) => a[k] === b[k]);

export function jobIdFrom(label: string): string {
	return label
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

function validZone(timezone: string): boolean {
	try {
		new Intl.DateTimeFormat('en', { timeZone: timezone });
		return true;
	} catch {
		return false;
	}
}

function Field({
	label,
	hint,
	children,
}: {
	label: string;
	hint?: ReactNode;
	children: (id: string, hintId: string | undefined) => ReactNode;
}) {
	const id = useId();
	return (
		<div className="flex flex-col gap-1.5">
			<label htmlFor={id} className="text-[13px] font-medium text-foreground">
				{label}
			</label>
			{children(id, hint ? `${id}-hint` : undefined)}
			{hint && (
				<p id={`${id}-hint`} className="text-xs text-muted-foreground">
					{hint}
				</p>
			)}
		</div>
	);
}

/** Mount it anew for each automation (`key`): what it opens with is fixed. */
export function AutomationForm({ job, onClose }: { job: Job | null; onClose: () => void }) {
	const qc = useQueryClient();
	const keep = `automation.${job?.id ?? 'new'}`;
	const [from, setFrom] = useState(() => draftOf(job));
	const [draft, setDraft] = useState(() => keptText<Draft>(keep) ?? from);
	const [restored] = useState(() => !same(draft, from));
	const [saving, setSaving] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);
	/** It was changed by someone else since this opened. */
	const [theirs, setTheirs] = useState<Job | null>(null);

	const set = (change: Partial<Draft>) => {
		const next = { ...draft, ...change };
		setDraft(next);
		setProblem(null);
		if (same(next, from)) forgetText(keep);
		else keepText(keep, next);
	};
	const discard = () => {
		forgetText(keep);
		onClose();
	};

	const cronOk = looksLikeCron(draft.schedule);
	const zoneOk = validZone(draft.timezone.trim());
	const ready = draft.label.trim() && draft.command.trim() && cronOk && zoneOk;

	const save = async (over: Draft) => {
		setSaving(true);
		setProblem(null);
		try {
			const now = (await readJobs())?.jobs ?? [];
			const id = job?.id ?? jobIdFrom(draft.label);
			const stored = now.find((j) => j.id === id) ?? null;
			if (!job && !id) throw new Error('Use at least one letter or number in the name.');
			if (!job && stored)
				throw new Error(`There is already an automation called “${stored.label || id}”.`);
			if (job && !stored) throw new Error('It was deleted meanwhile. To keep it, make a new one.');
			if (job && stored && !same(draftOf(stored), over)) {
				setTheirs(stored);
				return;
			}
			await settled(
				agentOpsUpsertJob({
					id,
					label: draft.label.trim(),
					schedule: draft.schedule.trim(),
					schedule_dialect: dialectOf(draft.schedule),
					timezone: draft.timezone.trim(),
					mode: draft.mode,
					command: draft.command.trim(),
					enabled: stored?.enabled ?? true,
					model: draft.model.trim() || null,
				})
			);
			discard();
		} catch (e) {
			setProblem(honestRpcError(e));
		} finally {
			setSaving(false);
			void qc.invalidateQueries({ queryKey: AGENT_OPS_JOBS_QUERY_KEY });
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
			<DialogContent className="flex max-h-[85vh] w-full max-w-[480px] flex-col">
				<DialogHeader>
					<DialogTitle>{job ? 'Edit automation' : 'New automation'}</DialogTitle>
					<DialogDescription>
						Saved in <span className="font-mono text-xs">{AGENT_OPS_JOBS_FILE}</span>
					</DialogDescription>
				</DialogHeader>
				<form
					className="flex min-h-0 flex-1 flex-col gap-4"
					onSubmit={(e: FormEvent) => {
						e.preventDefault();
						if (ready && !saving && !theirs) void save(from);
					}}
				>
					<div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-0.5">
						{restored && (
							<Notice
								tone="plain"
								title="This is what you typed last time"
								actions={
									<PanelButton
										kind="outline"
										onClick={() => {
											setDraft(from);
											forgetText(keep);
										}}
									>
										Start over
									</PanelButton>
								}
							>
								It was never saved.
							</Notice>
						)}
						<Field label="Name">
							{(id) => (
								<input
									id={id}
									className={cn(FIELD, 'h-8')}
									value={draft.label}
									placeholder="Weekly digest"
									onChange={(e) => set({ label: e.target.value })}
								/>
							)}
						</Field>
						<Field
							label="When"
							hint={
								cronOk
									? `${cronToWordsDialect(draft.schedule, dialectOf(draft.schedule))}. If this computer is asleep then, that run is skipped, not made up later.`
									: 'Five parts: minute, hour, day, month, weekday. “0 9 * * 1” is Mondays at 09:00.'
							}
						>
							{(id, hint) => (
								<input
									id={id}
									aria-describedby={hint}
									aria-invalid={!cronOk}
									className={cn(FIELD, 'h-8 font-mono')}
									value={draft.schedule}
									spellCheck={false}
									onChange={(e) => set({ schedule: e.target.value })}
								/>
							)}
						</Field>
						<Field
							label="Timezone"
							hint={zoneOk ? undefined : 'Not a timezone. Use a name such as Africa/Lagos.'}
						>
							{(id, hint) => (
								<input
									id={id}
									aria-describedby={hint}
									aria-invalid={!zoneOk}
									className={cn(FIELD, 'h-8')}
									value={draft.timezone}
									spellCheck={false}
									onChange={(e) => set({ timezone: e.target.value })}
								/>
							)}
						</Field>
						<Field label="What it runs">
							{(id) => (
								<select
									id={id}
									className={cn(FIELD, 'h-8')}
									value={draft.mode}
									onChange={(e) => set({ mode: e.target.value as Draft['mode'] })}
								>
									<option value="agent">An agent</option>
									<option value="script">A command</option>
								</select>
							)}
						</Field>
						<Field
							label={draft.mode === 'agent' ? 'Instruction' : 'Command'}
							hint={
								draft.mode === 'agent'
									? 'Name a skill or a workflow, or say what to do.'
									: undefined
							}
						>
							{(id, hint) => (
								<textarea
									id={id}
									rows={3}
									aria-describedby={hint}
									className={cn(FIELD, 'resize-y py-2', draft.mode === 'script' && 'font-mono')}
									value={draft.command}
									spellCheck={draft.mode === 'agent'}
									onChange={(e) => set({ command: e.target.value })}
								/>
							)}
						</Field>
						{draft.mode === 'agent' && (
							<Field label="Model" hint="Leave empty for the usual one.">
								{(id, hint) => (
									<input
										id={id}
										aria-describedby={hint}
										className={cn(FIELD, 'h-8')}
										value={draft.model}
										spellCheck={false}
										onChange={(e) => set({ model: e.target.value })}
									/>
								)}
							</Field>
						)}
						{theirs && (
							<Notice
								tone="warn"
								title="This automation changed while you were editing"
								actions={
									<>
										<PanelButton
											kind="outline"
											onClick={() => {
												const over = draftOf(theirs);
												setFrom(over);
												setTheirs(null);
												void save(over);
											}}
										>
											Keep mine
										</PanelButton>
										<PanelButton kind="quiet" onClick={discard}>
											Keep the other
										</PanelButton>
									</>
								}
							>
								Nothing is saved yet. It is now “{theirs.label}”,{' '}
								{cronToWordsDialect(theirs.schedule, theirs.schedule_dialect).toLowerCase()},
								running <span className="font-mono text-xs">{theirs.command}</span>.
							</Notice>
						)}
						{problem && (
							<p role="alert" className="text-[13px] text-[var(--danger-text)]">
								Not saved. {problem}
							</p>
						)}
					</div>
					<DialogFooter>
						<PanelButton kind="quiet" {...personOnly} disabled={saving} onClick={discard}>
							{same(draft, from) ? 'Cancel' : 'Discard'}
						</PanelButton>
						<PanelButton
							kind="primary"
							type="submit"
							disabled={!ready || saving || theirs !== null}
						>
							{saving ? 'Saving…' : job ? 'Save' : 'Make it'}
						</PanelButton>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
