// Settings › Terminal: shells, reopening after a restart, typing on a slow
// line, and on Windows where agents run.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { Plus, RefreshCw } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { usePaneStore } from '@/lib/panes/pane-store';
import { isWindows } from '@/lib/platform';
import { writeSettingsField } from '@/lib/settings/client';
import type { SettingsAgentEnvironment, SettingsWriteOptions } from '@/lib/settings/types';
import {
	AGENT_ENV_KEY,
	AGENT_WSL_DISTRO_KEY,
	RESUME_TERMINALS_KEY,
	useCustomShellProfiles,
	useDefaultShellProfile,
	useShellProfiles,
} from '@/lib/shell-profiles';
import { settingsGet, settingsSet } from '@/lib/tauri-cmd';
import { isBrowserHost } from '@/lib/transport';
import { SettingsFieldRow, useSettingsSection } from '@/shell/settings/field';
import {
	Choice,
	errorText,
	SELECT,
	SettingsBody,
	SettingsCard,
	SettingsEmpty,
	SettingsRow,
} from '@/shell/settings/section';
import { WslHealthSettingsRow } from '@/shell/wsl-health/wsl-health-settings-row';
import { createTerminalSession } from '@/terminal/single-terminal';
import { ClaudeAsksRow } from './-components/claude-asks-row';
import { CustomShellsStatus } from './-components/custom-shells-status';
import { LocalEchoSettingsRow } from './-components/local-echo-row';

interface EngineFieldValueMap {
	'engines.agentEnvironment': SettingsAgentEnvironment;
	'engines.agentWslDistro': string | null;
	'engines.resumeTerminals': boolean;
}

function TerminalPage() {
	const { scope, projectId, result, refresh } = useSettingsSection();
	const queryClient = useQueryClient();
	const {
		profiles,
		selectedProfile,
		setDefaultProfileId,
		isLoading,
		readError: defaultShellReadError,
		retryRead: retryDefaultShellRead,
	} = useDefaultShellProfile();
	const { refetch: refetchProfiles, isFetching } = useShellProfiles();
	const {
		addCustomProfile,
		removeCustomProfile,
		canEdit: canEditCustomProfiles,
		error: customProfilesError,
		refetch: refetchCustomProfiles,
		isCorrupt: customProfilesCorrupt,
		resetCorrupt: resetCorruptCustomProfiles,
		resetBackupKey: customProfilesBackupKey,
		resetError: customProfilesResetError,
		isResetting: isResettingCustomProfiles,
	} = useCustomShellProfiles();

	const [isAddingCustom, setIsAddingCustom] = useState(false);
	const [customLabel, setCustomLabel] = useState('');
	const [customCommand, setCustomCommand] = useState('');

	const isProject = scope === 'project';
	const engines = result?.effective.engines ?? {};
	const agentEnvOverride = engines.agentEnvironment;
	const agentWslDistroOverride = engines.agentWslDistro;
	const resumeTerminalsOverride = engines.resumeTerminals;

	async function writeEngine<K extends keyof EngineFieldValueMap>(
		field: K,
		value: EngineFieldValueMap[K]
	) {
		if (!projectId) return;
		await writeSettingsField({ scope: 'project', field, value, projectId } as SettingsWriteOptions);
		refresh();
	}

	const agentEnvQuery = useQuery<string>({
		queryKey: ['settings', AGENT_ENV_KEY],
		queryFn: async () => {
			const res = await settingsGet(AGENT_ENV_KEY);
			return res ?? 'native';
		},
		enabled: !isProject,
	});

	const agentWslDistroQuery = useQuery<string | null>({
		queryKey: ['settings', AGENT_WSL_DISTRO_KEY],
		queryFn: async () => {
			return await settingsGet(AGENT_WSL_DISTRO_KEY);
		},
		enabled: !isProject,
	});

	const agentEnvMutation = useMutation({
		mutationFn: async (envKind: string) => {
			if (isProject) {
				await writeEngine('engines.agentEnvironment', envKind as SettingsAgentEnvironment);
				return;
			}
			await settingsSet(AGENT_ENV_KEY, envKind);
		},
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: ['settings', AGENT_ENV_KEY] });
		},
	});

	const agentDistroMutation = useMutation({
		mutationFn: async (distro: string) => {
			if (isProject) {
				await writeEngine('engines.agentWslDistro', distro);
				return;
			}
			await settingsSet(AGENT_WSL_DISTRO_KEY, distro);
		},
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: ['settings', AGENT_WSL_DISTRO_KEY] });
		},
	});

	const resumeTerminalsQuery = useQuery<string>({
		queryKey: ['settings', RESUME_TERMINALS_KEY],
		queryFn: async () => {
			const res = await settingsGet(RESUME_TERMINALS_KEY);
			return res ?? 'true';
		},
		enabled: !isProject,
	});

	const resumeTerminalsMutation = useMutation({
		mutationFn: async (value: boolean) => {
			if (isProject) {
				await writeEngine('engines.resumeTerminals', value);
				return;
			}
			await settingsSet(RESUME_TERMINALS_KEY, value ? 'true' : 'false');
		},
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: ['settings', RESUME_TERMINALS_KEY] });
		},
	});

	const wslProfiles = profiles.filter((p) => p.kind === 'wsl');
	const currentAgentEnv = (isProject ? agentEnvOverride : agentEnvQuery.data) ?? 'native';
	const currentAgentDistro =
		(isProject ? agentWslDistroOverride : agentWslDistroQuery.data) ??
		(wslProfiles.length > 0 ? (wslProfiles[0].distro ?? 'default') : null);
	const resumeTerminalsEffective = isProject
		? (resumeTerminalsOverride ?? true)
		: resumeTerminalsQuery.data === 'true';
	// A failed read is "couldn't tell", not "off": the checkbox is disabled
	// and the reason shown instead of an unchecked box.
	const resumeTerminalsReadError = !isProject && resumeTerminalsQuery.isError;

	function openTestTerminal(cmd: string[], title: string) {
		const focusedId = usePaneStore.getState().focusedId;
		const sessionId = createTerminalSession({ cmd, title });
		usePaneStore.getState().addTab(focusedId, { kind: 'terminal', sessionId });
	}

	const handleSaveCustomProfile = () => {
		if (!customLabel.trim() || !customCommand.trim()) return;
		const parts = customCommand.trim().split(/\s+/);
		const saved = addCustomProfile({
			label: customLabel.trim(),
			icon: 'terminal',
			cmd: parts,
			kind: 'custom',
			distro: null,
		});
		// Refused while the saved list is unread — keep the form so nothing is lost.
		if (!saved) return;
		setCustomLabel('');
		setCustomCommand('');
		setIsAddingCustom(false);
	};
	const writeError =
		agentEnvMutation.error ?? agentDistroMutation.error ?? resumeTerminalsMutation.error;

	const shells = profiles.filter((p) => p.kind === 'custom');
	const detectedShells = profiles.filter((p) => p.kind !== 'custom');

	return (
		<SettingsBody>
			<SettingsCard
				title="New terminals"
				aside={
					<Button
						variant="outline"
						size="sm"
						onClick={() => void refetchProfiles()}
						disabled={isFetching}
					>
						<RefreshCw aria-hidden />
						{isFetching ? 'Looking…' : 'Look for shells again'}
					</Button>
				}
			>
				<SettingsFieldRow
					field="engines.defaultShellId"
					label="Shell"
					desc="What a new terminal tab opens with."
				>
					<div className="flex flex-col items-end gap-1">
						<select
							aria-label="Shell"
							value={selectedProfile.id}
							onChange={(e) => setDefaultProfileId(e.target.value)}
							className={SELECT}
							disabled={isLoading}
						>
							{profiles.map((p) => (
								<option key={p.id} value={p.id}>
									{p.label}
								</option>
							))}
						</select>
						{defaultShellReadError && (
							<ReadError
								testId="default-shell-read-error"
								text={defaultShellReadError}
								onRetry={retryDefaultShellRead}
							/>
						)}
					</div>
				</SettingsFieldRow>

				<ClaudeAsksRow />

				<SettingsFieldRow
					field="engines.resumeTerminals"
					label="Open terminals again after a restart"
					desc="Agents pick their sessions up too, where the engine can."
				>
					<div className="flex flex-col items-end gap-1">
						<Switch
							aria-label="Open terminals again after a restart"
							checked={resumeTerminalsEffective}
							onCheckedChange={(on) => resumeTerminalsMutation.mutate(on)}
							disabled={(resumeTerminalsQuery.isLoading && !isProject) || resumeTerminalsReadError}
						/>
						{resumeTerminalsReadError && (
							<ReadError
								text={`Couldn’t read this setting: ${errorText(resumeTerminalsQuery.error)}`}
								onRetry={() => void resumeTerminalsQuery.refetch()}
							/>
						)}
					</div>
				</SettingsFieldRow>

				{isBrowserHost() && <LocalEchoSettingsRow />}
			</SettingsCard>

			{isWindows && (
				<SettingsCard title="Where agents run">
					<SettingsFieldRow
						field="engines.agentEnvironment"
						label="Agents run in Windows or WSL"
						desc={
							wslProfiles.length > 0
								? 'Pick where Claude Code and the others are installed.'
								: 'No WSL distribution was found, so agents run in Windows.'
						}
					>
						<Choice
							label="Agents run in"
							value={currentAgentEnv}
							onChange={(v) => agentEnvMutation.mutate(v)}
							options={[
								{ value: 'native', label: 'Windows' },
								...(wslProfiles.length > 0 ? [{ value: 'wsl', label: 'WSL' }] : []),
							]}
						/>
					</SettingsFieldRow>
					<SettingsFieldRow
						field="engines.agentWslDistro"
						label="WSL distribution"
						desc={
							currentAgentEnv === 'wsl'
								? 'The one agents run inside.'
								: 'The one agents run inside, once they run in WSL.'
						}
					>
						{wslProfiles.length > 0 ? (
							<select
								aria-label="WSL distribution"
								value={currentAgentDistro ?? ''}
								disabled={currentAgentEnv !== 'wsl'}
								onChange={(e) => agentDistroMutation.mutate(e.target.value)}
								className={SELECT}
							>
								{wslProfiles.map((p) => (
									<option key={p.id} value={p.distro ?? 'default'}>
										{p.label}
									</option>
								))}
							</select>
						) : (
							<span className="text-xs text-muted-foreground">None found</span>
						)}
					</SettingsFieldRow>
					{wslProfiles.length > 0 ? (
						<WslHealthSettingsRow distro={currentAgentDistro} />
					) : (
						<SettingsRow
							anchor="wsl-health"
							label="WSL network"
							desc="Nothing to check without a WSL distribution."
						/>
					)}
				</SettingsCard>
			)}
			{writeError && (
				<p role="alert" className="m-0 text-xs text-[var(--danger-text)]">
					Couldn’t save that: {errorText(writeError)}
				</p>
			)}

			<SettingsCard
				title="Shells you added"
				anchor="engines.customShellProfiles"
				aside={
					!isAddingCustom && (
						<Button
							variant="outline"
							size="sm"
							onClick={() => setIsAddingCustom(true)}
							disabled={!canEditCustomProfiles}
						>
							<Plus aria-hidden />
							Add a shell
						</Button>
					)
				}
			>
				<CustomShellsStatus
					error={customProfilesError}
					isCorrupt={customProfilesCorrupt}
					onReset={resetCorruptCustomProfiles}
					onRetry={() => void refetchCustomProfiles()}
					isResetting={isResettingCustomProfiles}
					resetError={customProfilesResetError}
					resetBackupKey={customProfilesBackupKey}
				/>
				{isAddingCustom && (
					<form
						className="space-y-3 px-4 py-3"
						onSubmit={(e) => {
							e.preventDefault();
							handleSaveCustomProfile();
						}}
					>
						<div className="grid grid-cols-1 gap-3 @min-[44rem]/settings:grid-cols-2">
							<label htmlFor="shell-name" className="space-y-1 text-xs text-muted-foreground">
								Name
								<Input
									id="shell-name"
									autoFocus
									value={customLabel}
									onChange={(e) => setCustomLabel(e.target.value)}
									placeholder="Python with the project environment"
									className="text-[13px] md:text-[13px]"
								/>
							</label>
							<label htmlFor="shell-command" className="space-y-1 text-xs text-muted-foreground">
								Command
								<Input
									id="shell-command"
									value={customCommand}
									onChange={(e) => setCustomCommand(e.target.value)}
									placeholder="/opt/homebrew/bin/nu"
									spellCheck={false}
									className="font-mono text-[13px] md:text-[13px]"
								/>
							</label>
						</div>
						<div className="flex justify-end gap-2">
							<Button
								type="button"
								variant="ghost"
								size="sm"
								onClick={() => setIsAddingCustom(false)}
							>
								Cancel
							</Button>
							<Button
								type="submit"
								size="sm"
								disabled={!customLabel.trim() || !customCommand.trim() || !canEditCustomProfiles}
							>
								Add shell
							</Button>
						</div>
					</form>
				)}
				{shells.length === 0 && !isAddingCustom && !customProfilesError && (
					<SettingsEmpty title="None added">
						Add one to open terminals with a program Ikenga doesn’t find by itself.
					</SettingsEmpty>
				)}
				{shells.map((p) => (
					<ShellRow
						key={p.id}
						label={p.label}
						cmd={p.cmd}
						selected={p.id === selectedProfile.id}
						onOpen={() => openTestTerminal(p.cmd, p.label)}
						onRemove={canEditCustomProfiles ? () => removeCustomProfile(p.id) : undefined}
					/>
				))}
			</SettingsCard>

			<SettingsCard title="Shells on this computer" aside={`${detectedShells.length} found`}>
				{detectedShells.map((p) => (
					<ShellRow
						key={p.id}
						label={p.label}
						cmd={p.cmd}
						selected={p.id === selectedProfile.id}
						onOpen={() => openTestTerminal(p.cmd, p.label)}
					/>
				))}
			</SettingsCard>
		</SettingsBody>
	);
}

function ReadError({
	text,
	onRetry,
	testId,
}: {
	text: string;
	onRetry: () => void;
	testId?: string;
}) {
	return (
		<div
			role="alert"
			data-testid={testId}
			className="flex flex-wrap items-center gap-2 text-xs text-[var(--danger-text)]"
		>
			<span>{text}</span>
			<Button
				variant="link"
				size="sm"
				className="h-auto p-0 text-xs text-foreground underline"
				onClick={onRetry}
			>
				Try again
			</Button>
		</div>
	);
}

function ShellRow({
	label,
	cmd,
	selected,
	onOpen,
	onRemove,
}: {
	label: string;
	cmd: string[];
	selected: boolean;
	onOpen: () => void;
	onRemove?: () => void;
}) {
	return (
		<SettingsRow
			label={label}
			desc={
				<>
					<span className="font-mono">{cmd.join(' ')}</span>
					{selected && ' · used for new terminals'}
				</>
			}
		>
			<div className="flex items-center gap-2">
				<Button variant="outline" size="sm" onClick={onOpen}>
					Open
					<span className="sr-only"> {label}</span>
				</Button>
				{onRemove && (
					<Button variant="ghost" size="sm" onClick={onRemove}>
						Remove
						<span className="sr-only"> {label}</span>
					</Button>
				)}
			</div>
		</SettingsRow>
	);
}

export const Route = createFileRoute('/settings/terminal')({
	component: TerminalPage,
});
