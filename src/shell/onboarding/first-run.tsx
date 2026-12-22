// First run, on one page: check the engine, choose a folder, optionally say
// what to do, start. Nothing is stored until something is chosen, and looking
// around first is always possible, engine or not.

import { useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useState } from 'react';

import { defaultCwd } from '@/lib/shell/default-cwd';
import { useShellStore } from '@/lib/shell/shell-store';
import { useAgentDetect } from '@/lib/shell/use-agent-detect';
import type { DetectedAgent } from '@/lib/tauri-cmd';
import { toast } from '@/lib/toast';
import { isRemoteWebSession } from '@/lib/transport';
import { honestRpcError } from '@/lib/transport/unavailable';
import { PanelButton } from '@/shell/notifications/needs-you-row';

import { EngineRow } from './engine-body';
import {
	CUSTOM_ENGINE,
	customAgent,
	ENGINE_IDS,
	ENGINES,
	type EngineChoice,
	engineName,
	engineState,
	engineToPayload,
} from './engines';
import { openProject, ProjectRow, useFolders } from './project-body';
import { FOCUS, Row } from './row';
import { openInWorkspace, startFirstSession } from './start-session';

function storedCustom(): DetectedAgent | null {
	const p = useShellStore.getState().onboarding.steps.engine.payload as EngineChoice | undefined;
	return p?.agentId === CUSTOM_ENGINE && p.executablePath ? customAgent(p.executablePath) : null;
}

export function FirstRun() {
	const navigate = useNavigate();
	const remote = isRemoteWebSession();
	const [again] = useState(() => useShellStore.getState().onboarding.mode === 'edit');
	const chosen = useShellStore((s) => s.onboarding.selectedAgentId ?? s.defaultEngineId);
	const setSelectedAgentId = useShellStore((s) => s.setSelectedAgentId);
	const setDefaultEngineId = useShellStore((s) => s.setDefaultEngineId);
	const setPayload = useShellStore((s) => s.setOnboardingPayload);
	const startOnboarding = useShellStore((s) => s.startOnboarding);
	const finish = useShellStore((s) => s.finishOnboarding);

	const { results, refresh } = useAgentDetect(ENGINE_IDS);
	const [custom, setCustom] = useState(storedCustom);
	const engine = engineState(results, chosen, custom);
	const agent = engine.kind === 'ready' || engine.kind === 'signed-out' ? engine.agent : null;
	const folders = useFolders(again);
	const folder = folders.selected;
	const [instruction, setInstruction] = useState('');
	const [busy, setBusy] = useState<'start' | 'look' | null>(null);
	const [error, setError] = useState<string | null>(null);
	const reasonId = useId();

	useEffect(() => startOnboarding(), [startOnboarding]);

	const chooseEngine = (a: DetectedAgent) => {
		if (a.id === CUSTOM_ENGINE) setCustom(a);
		setSelectedAgentId(a.id);
		setDefaultEngineId(a.id);
		setPayload<EngineChoice>('engine', engineToPayload(a));
	};
	const chooseFolder = async () => {
		if (!folder) return null;
		const project = await openProject(folder);
		setPayload('project', {
			mode: 'detected',
			projectId: project.id,
			projectName: project.display_name,
			projectRoot: folder.path,
		});
		return project;
	};

	const blocked = !agent
		? engine.kind === 'checking'
			? 'Still looking for a coding agent.'
			: 'A session needs a coding agent. You can look around without one.'
		: !folder
			? 'Choose a folder first.'
			: null;
	const takesInstruction = !agent || ENGINES.some((e) => e.id === agent.id && e.starts);

	const start = async () => {
		if (blocked || busy || !agent || !folder) return;
		setBusy('start');
		setError(null);
		try {
			await chooseFolder();
			const sessionId = await startFirstSession(
				agent,
				folder.path,
				takesInstruction ? instruction : ''
			);
			chooseEngine(agent);
			finish();
			void navigate({ to: '/' });
			void openInWorkspace({ kind: 'terminal', sessionId });
		} catch (err) {
			setError(honestRpcError(err));
			setBusy(null);
		}
	};

	/** Leave without a session. `path` opens a page on the way out. */
	const look = async (path?: string) => {
		if (busy) return;
		setBusy('look');
		// Only what the person chose, or what costs nothing: a found engine
		// becomes the default one if there is none.
		if (agent && !chosen) chooseEngine(agent);
		if (folders.explicit) {
			try {
				await chooseFolder();
			} catch (err) {
				toast({ label: `Couldn't open ${folder?.name}: ${honestRpcError(err)}`, variant: 'error' });
			}
		}
		finish();
		void navigate({ to: again ? '/settings/engines' : '/' });
		if (path) void openInWorkspace({ kind: 'route', path });
	};

	return (
		<div
			data-testid="first-run"
			className="@container/first h-full overflow-y-auto bg-background text-[13px] text-foreground"
		>
			<main className="mx-auto flex w-full max-w-[720px] flex-col gap-7 px-5 py-10 @min-[48rem]/first:pt-[11vh]">
				<header className="flex flex-col gap-2.5">
					<h1 className="font-display text-3xl font-medium leading-tight @min-[40rem]/first:text-[40px]">
						{again ? 'Set up again' : 'Start your first session'}
					</h1>
					<p className="text-base text-muted-foreground">
						{again
							? 'Change your engine or folder. Everything else stays as it is.'
							: remote
								? "Ikenga runs the coding agents on the server you're connected to. Two things to check, then you're in."
								: "Ikenga runs the coding agents already on your computer. Two things to check, then you're in."}
					</p>
				</header>

				<div className="overflow-hidden rounded-[var(--radius-lg)] border border-border bg-[var(--bg-surface)]">
					<EngineRow
						state={engine}
						results={results}
						refresh={refresh}
						onChoose={chooseEngine}
						remote={remote}
						cwd={folder?.path ?? defaultCwd()}
						startOpen={again}
					/>
					<ProjectRow folders={folders} remote={remote} />
					<Row
						id="instruction"
						number={3}
						title="Give it something to do"
						detail={
							takesInstruction
								? 'Optional. You can also start with an empty session.'
								: `${agent?.id === CUSTOM_ENGINE ? agent.display : engineName(agent?.id ?? '')} can't be given one from here. Type it once the session opens.`
						}
					>
						{takesInstruction && (
							<input
								type="text"
								aria-label="First instruction"
								value={instruction}
								onChange={(e) => setInstruction(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === 'Enter' && !e.nativeEvent.isComposing) void start();
								}}
								placeholder="Read this project and tell me where to start"
								className={`mt-2.5 h-11 w-full rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-sunken)] px-3.5 text-sm text-foreground placeholder:text-muted-foreground ${FOCUS}`}
							/>
						)}
					</Row>
				</div>

				<div className="flex flex-col gap-2">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<PanelButton kind="quiet" disabled={busy !== null} onClick={() => void look()}>
							{again ? 'Done' : 'Look around first'}
						</PanelButton>
						<PanelButton
							kind={blocked ? 'outline' : 'primary'}
							disabled={blocked !== null || busy !== null}
							aria-busy={busy === 'start' || undefined}
							aria-describedby={blocked ? reasonId : undefined}
							onClick={() => void start()}
						>
							<span className="max-w-[22rem] truncate">
								{busy === 'start'
									? 'Starting…'
									: folder
										? `Start session in ${folder.name}`
										: 'Start session'}
							</span>
						</PanelButton>
					</div>
					{error ? (
						<p
							role="alert"
							className="text-right text-[var(--danger-text)] [overflow-wrap:anywhere]"
						>
							Not started: {error}
						</p>
					) : (
						blocked && (
							<p id={reasonId} className="text-right text-muted-foreground">
								{blocked}
							</p>
						)
					)}
				</div>

				{!again && (
					<p className="text-muted-foreground">
						Theme, shortcuts and extra packages can wait. You'll find them in Settings and Ngwa.
						{!remote && (
							<>
								{' '}
								Coming from another computer?{' '}
								<button
									type="button"
									disabled={busy !== null}
									onClick={() => void look('/settings/storage')}
									className={`rounded-[var(--radius-xs)] underline underline-offset-2 hover:text-foreground ${FOCUS}`}
								>
									Restore a backup
								</button>
							</>
						)}
					</p>
				)}
			</main>
		</div>
	);
}
