import { useQuery, useQueryClient } from '@tanstack/react-query';

import {
	type DefaultSink,
	type StackMode,
	GLOBAL_KEYS,
	parseDefaultSink,
	setGlobalDefaultSink,
	setGlobalStackMode,
} from '@/shell/artifact-studio/grid-settings';
import { settingsGet } from '@/lib/tauri-cmd';
import {
	type HandoffPref,
	loadHandoffPref,
	saveHandoffPref,
} from '@/shell/artifact-wizard/handoff-pref';
import { writeSettingsField } from '@/lib/settings/client';
import type { SettingsWriteOptions } from '@/lib/settings/types';
import { SettingsFieldRow, useSettingsSection } from '@/shell/settings/field';
import { Choice } from '@/shell/settings/section';

const ARTIFACT_GRID_GLOBAL_QK = ['settings', 'artifact-grid', 'global'] as const;
const HANDOFF_PREF_QK = ['settings', 'artifact-grid', 'handoff-pref'] as const;

// Schema destination for these three fields: `workspace.artifact.{defaultSink,
// stackMode, terminalHandoff}` (drafts/settings-schema.md §2.1). Personal
// scope keeps writing the legacy settings_kv rows directly (the same rows
// the file-backed cache mirrors back into `effective.workspace.artifact`),
// matching the pattern `engines.tsx`'s TerminalSectionBody uses for
// engines.agentEnvironment / .agentWslDistro / .resumeTerminals. Project
// scope writes through the settings client so these fields get a project
// override marker + revert like every other D-03 field.
interface ArtifactFieldValueMap {
	'workspace.artifact.defaultSink': DefaultSink;
	'workspace.artifact.stackMode': StackMode;
	'workspace.artifact.terminalHandoff': HandoffPref;
}

export function ArtifactGridSectionBody() {
	const qc = useQueryClient();
	const { scope, projectId, result, refresh } = useSettingsSection();
	const isProject = scope === 'project';
	const artifactOverride = result?.effective.workspace?.artifact;

	const q = useQuery({
		queryKey: ARTIFACT_GRID_GLOBAL_QK,
		queryFn: async () => {
			const [sink, stack] = await Promise.all([
				settingsGet(GLOBAL_KEYS.defaultSink),
				settingsGet(GLOBAL_KEYS.stackMode),
			]);
			return {
				defaultSink: parseDefaultSink(sink) ?? 'auto',
				stackMode: (stack === 'expanded' ? 'expanded' : 'collapsed') as StackMode,
			};
		},
		staleTime: 10_000,
		enabled: !isProject,
	});

	const handoffQ = useQuery({
		queryKey: HANDOFF_PREF_QK,
		queryFn: loadHandoffPref,
		staleTime: 10_000,
		enabled: !isProject,
	});

	async function writeArtifact<K extends keyof ArtifactFieldValueMap>(
		field: K,
		value: ArtifactFieldValueMap[K]
	) {
		if (!projectId) return;
		await writeSettingsField({ scope: 'project', field, value, projectId } as SettingsWriteOptions);
		refresh();
	}

	const onSink = async (v: DefaultSink) => {
		if (isProject) {
			await writeArtifact('workspace.artifact.defaultSink', v);
			return;
		}
		await setGlobalDefaultSink(v);
		qc.invalidateQueries({ queryKey: ARTIFACT_GRID_GLOBAL_QK });
	};
	const onStack = async (v: StackMode) => {
		if (isProject) {
			await writeArtifact('workspace.artifact.stackMode', v);
			return;
		}
		await setGlobalStackMode(v);
		qc.invalidateQueries({ queryKey: ARTIFACT_GRID_GLOBAL_QK });
	};
	const onHandoff = async (v: HandoffPref) => {
		if (isProject) {
			await writeArtifact('workspace.artifact.terminalHandoff', v);
			return;
		}
		await saveHandoffPref(v);
		qc.invalidateQueries({ queryKey: HANDOFF_PREF_QK });
	};

	const sink = (isProject ? artifactOverride?.defaultSink : q.data?.defaultSink) ?? 'auto';
	const stack = (isProject ? artifactOverride?.stackMode : q.data?.stackMode) ?? 'collapsed';
	const handoff = (isProject ? artifactOverride?.terminalHandoff : handoffQ.data) ?? 'ask';

	return (
		<>
			<SettingsFieldRow
				field="workspace.artifact.defaultSink"
				label="Text sent from an artifact goes to"
				desc="Automatic picks the session in front, or a new terminal if there’s none."
			>
				<Choice
					label="Text sent from an artifact goes to"
					value={sink}
					options={SINKS}
					onChange={(v) => void onSink(v)}
				/>
			</SettingsFieldRow>
			<SettingsFieldRow
				field="workspace.artifact.stackMode"
				label="Artifacts with several versions"
				desc="Start open shows every version in the list."
			>
				<Choice
					label="Artifacts with several versions"
					value={stack}
					options={STACKS}
					onChange={(v) => void onStack(v)}
				/>
			</SettingsFieldRow>
			<SettingsFieldRow
				field="workspace.artifact.terminalHandoff"
				label="When an agent finishes an artifact, its terminal"
				desc="Moves beside the artifact, or stays where it is."
			>
				<Choice
					label="When an agent finishes an artifact, its terminal"
					value={handoff}
					options={HANDOFFS}
					onChange={(v) => void onHandoff(v)}
				/>
			</SettingsFieldRow>
		</>
	);
}

const SINKS: ReadonlyArray<{ value: DefaultSink; label: string }> = [
	{ value: 'auto', label: 'Automatic' },
	{ value: 'terminal', label: 'Terminal' },
	{ value: 'chi', label: 'Chi' },
	{ value: 'clipboard', label: 'Clipboard' },
];
const STACKS: ReadonlyArray<{ value: StackMode; label: string }> = [
	{ value: 'collapsed', label: 'Start closed' },
	{ value: 'expanded', label: 'Start open' },
];
const HANDOFFS: ReadonlyArray<{ value: HandoffPref; label: string }> = [
	{ value: 'ask', label: 'Ask me' },
	{ value: 'attach', label: 'Moves' },
	{ value: 'keep', label: 'Stays' },
];
