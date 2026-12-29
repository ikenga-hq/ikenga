// Settings › Engines: the programs agents run on, what state each is in, and
// which one new sessions use. Shells and terminals have their own page.

import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { Check, Copy, Play, RefreshCw } from 'lucide-react';
import { type ReactNode, useState } from 'react';

import { Button } from '@/components/ui/button';
import { WslUnavailableChip, WslUnavailableNotice } from '@/components/wsl-unavailable-notice';
import {
	agentUnavailableText,
	firstAgentUnavailableText,
	isRunnableAgent,
} from '@/lib/agent-unavailable';
import { copyText } from '@/lib/clipboard';
import { usePaneStore } from '@/lib/panes/pane-store';
import { isWindows } from '@/lib/platform';
import { writeSettingsField } from '@/lib/settings/client';
import type { SettingsWriteOptions } from '@/lib/settings/types';
import { AGENT_ENV_KEY, AGENT_WSL_DISTRO_KEY } from '@/lib/shell-profiles';
import { useShellStore } from '@/lib/shell/shell-store';
import { type DetectedAgent, detectAgents, settingsGet } from '@/lib/tauri-cmd';
import { openExternalUrl } from '@/lib/transport';
import {
	CUSTOM_ENGINE,
	ENGINES,
	type KnownEngine,
	listedEngineId,
	storedEngineId,
} from '@/shell/onboarding/engines';
import { EngineLogo } from '@/shell/onboarding/engine-logo';
import { ConversationsSwitch } from '@/shell/settings/conversations-switch';
import { SettingsFieldRow, useSettingsSection } from '@/shell/settings/field';
import {
	errorText,
	SELECT,
	SettingsBody,
	SettingsCard,
	SettingsEmpty,
	SettingsFailed,
	SettingsLoading,
	SettingsRow,
	State,
} from '@/shell/settings/section';
import { type AgentEngineKind, buildAgentWrappedCmd } from '@/terminal/claude-wrap';
import { createClaudeTerminalSession, createTerminalSession } from '@/terminal/single-terminal';
import { ClaudeStartCard } from './-components/claude-start-card';

const OFFLINE_AGENT_ID = 'engine-noop';

/** The engines Ikenga can start a terminal session with. */
const STARTS: Readonly<Record<string, AgentEngineKind>> = {
	'claude-code': 'claude',
	codex: 'codex',
	'gemini-cli': 'gemini',
	'antigravity-cli': 'antigravity',
};

function EnginesPage() {
	return (
		<SettingsBody>
			<EngineSectionBody />
			<SettingsCard title="Agent files" anchor="agent-files">
				<SettingsRow
					label="Skills, agents, commands and hooks"
					desc="Everything Claude Code finds in your projects and your home folder."
				>
					<Button asChild variant="outline" size="sm">
						<Link to="/claude">Open the list</Link>
					</Button>
				</SettingsRow>
			</SettingsCard>
		</SettingsBody>
	);
}

/** Exported for tests. */
export function EngineSectionBody() {
	const detected = useQuery<DetectedAgent[]>({
		queryKey: ['settings', 'agent', 'detect'],
		queryFn: detectAgents,
		refetchOnWindowFocus: false,
	});
	const agents = detected.data ?? [];
	const runnable = agents.filter(isRunnableAgent);
	// One notice above the rows when any agent couldn't be checked; the rows
	// carry only a short chip, so the reason is said once.
	const wslNotice = firstAgentUnavailableText(agents);
	const missing = ENGINES.filter((e) => !agents.some((a) => a.id === listedEngineId(e.id)));
	const current = useCurrentEngine();

	const row = (agent: DetectedAgent) => (
		<EngineRow key={agent.id} agent={agent} used={agent.id === current.id} />
	);
	const signIn = runnable.filter((a) => a.authed === false);
	const ready = runnable.filter((a) => a.authed !== false);
	const unchecked = agents.filter((a) => !isRunnableAgent(a));

	return (
		<>
			<SettingsCard title="New sessions">
				<SettingsFieldRow
					field="engines.defaultEngineId"
					label="Engine for new sessions"
					desc="You can pick another each time you start one."
				>
					<select
						aria-label="Engine for new sessions"
						className={SELECT}
						value={current.id ?? ''}
						disabled={!detected.isSuccess}
						onChange={(e) => {
							const agent = runnable.find((a) => a.id === e.target.value) ?? null;
							void current.choose(agent, e.target.value);
						}}
					>
						{!current.id && <option value="">Not chosen</option>}
						{current.id && !runnable.some((a) => a.id === current.id) && (
							<option value={current.id}>
								{current.id === OFFLINE_AGENT_ID
									? 'None'
									: current.id === CUSTOM_ENGINE
										? 'Your own program'
										: `${current.id} (not found here)`}
							</option>
						)}
						{runnable.map((a) => (
							<option key={a.id} value={a.id}>
								{a.display}
							</option>
						))}
					</select>
				</SettingsFieldRow>
				{current.error && (
					<p role="alert" className="m-0 px-4 py-2 text-xs text-[var(--danger-text)]">
						Couldn’t change it: {current.error}
					</p>
				)}
			</SettingsCard>

			<ConversationsSwitch />

			<ClaudeStartCard />

			<SettingsCard
				title="On this computer"
				anchor="engine-list"
				aside={
					<Button
						variant="outline"
						size="sm"
						onClick={() => void detected.refetch()}
						disabled={detected.isFetching}
					>
						<RefreshCw aria-hidden />
						{detected.isFetching ? 'Looking…' : 'Look again'}
					</Button>
				}
			>
				{detected.isLoading && <SettingsLoading label="Looking for engines…" />}
				{detected.isError && (
					<SettingsFailed
						what="Couldn’t look for engines"
						why={errorText(detected.error)}
						onRetry={() => void detected.refetch()}
					/>
				)}
				{wslNotice && (
					<div className="px-4 py-3">
						<WslUnavailableNotice
							text={wslNotice}
							actions={
								<Button variant="ghost" size="sm" onClick={() => void detected.refetch()}>
									Try again
								</Button>
							}
						/>
					</div>
				)}
				{detected.isSuccess && agents.length === 0 && (
					<SettingsEmpty title="No engines found">
						Agents need one to run. Claude Code is the usual choice; how to install each is below.
					</SettingsEmpty>
				)}
				{signIn.map(row)}
				{unchecked.map(row)}
				{ready.map(row)}
			</SettingsCard>

			{detected.isSuccess && missing.length > 0 && (
				<SettingsCard title="Not installed" aside={`${missing.length} engines`}>
					{missing.map((e) => (
						<MissingRow key={e.id} engine={e} />
					))}
				</SettingsCard>
			)}
		</>
	);
}

function useCurrentEngine() {
	const { scope, projectId, result, refresh } = useSettingsSection();
	const own = useShellStore((s) => s.defaultEngineId ?? s.onboarding.selectedAgentId);
	const setDefaultEngineId = useShellStore((s) => s.setDefaultEngineId);
	const setSelectedAgentId = useShellStore((s) => s.setSelectedAgentId);
	const [error, setError] = useState<string | null>(null);
	const isProject = scope === 'project';
	const id = (isProject ? result?.effective.engines?.defaultEngineId : null) ?? own;

	async function choose(agent: DetectedAgent | null, value: string) {
		if (!agent) return;
		setError(null);
		try {
			if (isProject) {
				if (!projectId) return;
				await writeSettingsField({
					scope: 'project',
					field: 'engines.defaultEngineId',
					value: storedEngineId(value),
					projectId,
				} as SettingsWriteOptions);
				refresh();
				return;
			}
			setSelectedAgentId(storedEngineId(agent.id));
			setDefaultEngineId(storedEngineId(agent.id));
		} catch (e) {
			setError(errorText(e));
		}
	}
	return { id: id ? listedEngineId(id) : null, choose, error };
}

function SignInState({ agent }: { agent: DetectedAgent }) {
	if (agent.authed === true) return <State tone="live">Signed in</State>;
	if (agent.authed === false) return <State tone="needs">Nobody is signed in</State>;
	return <State tone="quiet">Couldn’t tell if it’s signed in</State>;
}

function EngineRow({ agent, used }: { agent: DetectedAgent; used: boolean }) {
	const [startError, setStartError] = useState<string | null>(null);
	const unavailable = agentUnavailableText(agent);
	const engine = STARTS[agent.id];
	const docs = agent.auth_hint?.startsWith('http') ? agent.auth_hint : null;

	async function start() {
		if (!engine) return;
		setStartError(null);
		try {
			await startSession(engine, agent.display);
		} catch (e) {
			setStartError(errorText(e));
		}
	}

	return (
		<SettingsRow
			label={
				<span className="flex min-w-0 items-center gap-2.5">
					<EngineLogo engineId={agent.id} size={20} />
					<span className="min-w-0">{agent.display}</span>
				</span>
			}
			desc={
				<span className="flex flex-col gap-0.5" data-engine={agent.id}>
					{used && <span>Used for new sessions</span>}
					{!unavailable && (
						<span className="font-mono">
							{agent.version ?? 'Version unknown'} · {agent.executable_path}
						</span>
					)}
					{agent.authed === false && !docs && (
						<span>{agent.auth_hint ?? 'Start a session and sign in there. Then look again.'}</span>
					)}
					{startError && (
						<span role="alert" className="text-[var(--danger-text)]">
							Couldn’t start a session: {startError}
						</span>
					)}
				</span>
			}
		>
			<div className="flex flex-wrap items-center gap-2">
				{unavailable ? (
					<WslUnavailableChip title={unavailable} testId="engine-auth-unavailable" />
				) : (
					<SignInState agent={agent} />
				)}
				{agent.authed === false && docs && (
					<Button
						variant="outline"
						size="sm"
						onClick={() => void openExternalUrl(docs).catch((e) => setStartError(errorText(e)))}
					>
						How to sign in
					</Button>
				)}
				{engine && !unavailable && (
					<Button variant="outline" size="sm" onClick={() => void start()}>
						<Play aria-hidden />
						Start a session
						<span className="sr-only"> with {agent.display}</span>
					</Button>
				)}
			</div>
		</SettingsRow>
	);
}

function MissingRow({ engine }: { engine: KnownEngine }) {
	const [open, setOpen] = useState(false);
	const [copied, setCopied] = useState(false);
	const [error, setError] = useState<string | null>(null);
	let how: ReactNode = null;
	if (open) {
		how = (
			<div className="flex flex-wrap items-center gap-2 pt-1">
				{engine.install && (
					<>
						<span>Run this in a terminal, then look again:</span>
						<code className="rounded bg-[var(--bg-sunken)] px-1.5 py-0.5 font-mono text-foreground">
							{engine.install}
						</code>
						<Button
							variant="ghost"
							size="sm"
							onClick={async () => setCopied(await copyText(engine.install ?? ''))}
						>
							{copied ? <Check aria-hidden /> : <Copy aria-hidden />}
							{copied ? 'Copied' : 'Copy command'}
						</Button>
					</>
				)}
				<Button
					variant="link"
					size="sm"
					className="h-auto p-0 text-xs text-foreground underline"
					onClick={() => void openExternalUrl(engine.guide).catch((e) => setError(errorText(e)))}
				>
					Open its guide
				</Button>
				{error && (
					<span role="alert" className="text-[var(--danger-text)]">
						{error}
					</span>
				)}
			</div>
		);
	}
	return (
		<SettingsRow label={engine.name} desc={how}>
			<Button variant="outline" size="sm" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
				How to install
				<span className="sr-only"> {engine.name}</span>
			</Button>
		</SettingsRow>
	);
}

/** Opens a terminal running `engine`, in WSL when agents run there. */
async function startSession(engine: AgentEngineKind, title: string) {
	const env = isWindows ? await settingsGet(AGENT_ENV_KEY) : null;
	const inWsl = env === 'wsl';
	const wslDistro = inWsl ? ((await settingsGet(AGENT_WSL_DISTRO_KEY)) ?? undefined) : undefined;
	const shellTarget = inWsl ? 'wsl' : isWindows ? 'native' : 'posix';
	const sessionId =
		engine === 'claude'
			? createClaudeTerminalSession({ shellTarget, wslDistro })
			: createTerminalSession({
					cmd: buildAgentWrappedCmd({ engine, shellTarget, wslDistro }),
					title,
				});
	const panes = usePaneStore.getState();
	panes.addTab(panes.focusedId, { kind: 'terminal', sessionId });
}

export const Route = createFileRoute('/settings/engines')({
	component: EnginesPage,
});
