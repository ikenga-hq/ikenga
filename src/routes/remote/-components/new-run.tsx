// Start a run from the phone: engine, project, prompt, on `chi_run`. A run
// takes its prompt once and can't be answered afterwards (its input closes
// with the prompt), so the form says what that means for permissions and never
// asks for a mode that skips them.

import { type FormEvent, useEffect, useState } from 'react';

import { type AccessStatus, disabledReason, parseAccessError } from '@/lib/access/client';
import {
	chiRun,
	type DetectedAgent,
	detectAgents,
	type Project,
	projectGetActive,
	projectList,
} from '@/lib/tauri-cmd';
import { offeredEngines } from '@/shell/companion/offered-engines';

import { ScreenHead } from './conversation-screen';

/** Engines a server's `chi_run` can start (`chi_exec::build_engine_command`).
 *  Detection also finds CLIs it can't. */
const RUN_ENGINES = new Set(['claude-code', 'codex', 'antigravity-cli', 'opencode', 'pi']);

export function runEngines(detected: readonly DetectedAgent[]): { id: string; label: string }[] {
	return offeredEngines(null, detected)
		.filter((id) => RUN_ENGINES.has(id))
		.map((id) => ({ id, label: detected.find((a) => a.id === id)?.display || id }));
}

const FIELD =
	'w-full rounded-md border border-[var(--border)] bg-[var(--bg-sunken)] px-2.5 py-2 text-[length:var(--text-body)] text-[var(--fg)] disabled:opacity-60';
const LABEL =
	'flex flex-col gap-1 text-[length:var(--text-micro)] font-medium text-[var(--fg-muted)]';

export function NewRunScreen({
	status,
	onBack,
	onStarted,
}: {
	status: AccessStatus;
	onBack: () => void;
	onStarted: (runId: string) => void;
}) {
	const [agents, setAgents] = useState<DetectedAgent[] | null>(null);
	const [projects, setProjects] = useState<Project[]>([]);
	const [engine, setEngine] = useState('');
	const [projectId, setProjectId] = useState('');
	const [prompt, setPrompt] = useState('');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const blocked = disabledReason('chi_run', status);

	useEffect(() => {
		let live = true;
		detectAgents()
			.then((found) => {
				if (!live) return;
				setAgents(found);
				setEngine((e) => e || (runEngines(found)[0]?.id ?? ''));
			})
			.catch((e) => {
				if (!live) return;
				setAgents([]);
				setError(parseAccessError(e).message);
			});
		// Projects are a convenience: without them a run starts in the home folder.
		Promise.all([projectList(), projectGetActive().catch(() => null)])
			.then(([list, active]) => {
				if (!live) return;
				const rooted = list.filter((p) => p.root_path);
				setProjects(rooted);
				setProjectId((id) => id || (rooted.find((p) => p.id === active?.id)?.id ?? ''));
			})
			.catch(() => {});
		return () => {
			live = false;
		};
	}, []);

	const engines = runEngines(agents ?? []);
	const cwd = projects.find((p) => p.id === projectId)?.root_path;
	const noEngine = agents !== null && engines.length === 0;

	const start = async (e: FormEvent) => {
		e.preventDefault();
		if (blocked || busy || !engine || !prompt.trim()) return;
		setBusy(true);
		setError(null);
		try {
			// No `mode`: the engine's own default permissions apply.
			const res = await chiRun({
				engineId: engine,
				prompt: prompt.trim(),
				...(cwd ? { cwd } : {}),
			});
			if (res.status === 'failed') {
				setError(res.error ?? 'The run failed to start.');
				return;
			}
			onStarted(res.run_id);
		} catch (err) {
			setError(parseAccessError(err).message);
		} finally {
			setBusy(false);
		}
	};

	return (
		<>
			<ScreenHead title="New run" onBack={onBack} />
			<form
				onSubmit={start}
				aria-label="New run"
				className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3"
			>
				<label className={LABEL}>
					Engine
					<select
						value={engine}
						onChange={(e) => setEngine(e.target.value)}
						disabled={Boolean(blocked) || engines.length === 0}
						className={FIELD}
					>
						{engines.length === 0 && (
							<option value="">{agents === null ? 'Checking…' : 'No engine found'}</option>
						)}
						{engines.map((x) => (
							<option key={x.id} value={x.id}>
								{x.label}
							</option>
						))}
					</select>
				</label>
				<label className={LABEL}>
					Project
					<select
						value={projectId}
						onChange={(e) => setProjectId(e.target.value)}
						disabled={Boolean(blocked)}
						className={FIELD}
					>
						<option value="">No project (home folder)</option>
						{projects.map((p) => (
							<option key={p.id} value={p.id}>
								{p.display_name}
							</option>
						))}
					</select>
				</label>
				<label className={LABEL}>
					Prompt
					<textarea
						value={prompt}
						onChange={(e) => setPrompt(e.target.value)}
						disabled={Boolean(blocked)}
						rows={6}
						className={`${FIELD} resize-y`}
					/>
				</label>
				{engine === 'claude-code' && (
					<p className="m-0 text-[length:var(--text-micro)] leading-relaxed text-[var(--fg-muted)]">
						A run can't ask you for permission. Claude can use only the tools your settings already
						allow; if it needs another one, it goes on without it or gets stuck. For work that needs
						approvals, use Claude in a terminal.
					</p>
				)}
				{(blocked || noEngine) && (
					<p role="status" className="m-0 text-[length:var(--text-micro)] text-[var(--fg-muted)]">
						{blocked ?? 'No signed-in agent CLI was found on the server.'}
					</p>
				)}
				{error && (
					<p role="alert" className="m-0 text-[length:var(--text-micro)] text-[var(--danger)]">
						{error}
					</p>
				)}
				<button
					type="submit"
					disabled={Boolean(blocked) || busy || !engine || !prompt.trim()}
					className="min-h-10 rounded-[var(--radius-sm)] border border-[var(--primary)] bg-[var(--primary)] px-3 text-[length:var(--text-body-sm)] font-medium text-[var(--primary-fg)] disabled:opacity-45"
				>
					{busy ? 'Starting…' : 'Start run'}
				</button>
			</form>
		</>
	);
}
