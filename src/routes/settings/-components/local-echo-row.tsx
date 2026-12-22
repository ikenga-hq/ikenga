import { SettingsFieldRow } from '@/shell/settings/field';
import { Choice } from '@/shell/settings/section';
import type { LocalEchoMode } from '@/terminal/local-echo/engine';
import { useLocalEchoSettings } from '@/terminal/local-echo/settings';

const OPTIONS: { value: LocalEchoMode; label: string }[] = [
	{ value: 'auto', label: 'When slow' },
	{ value: 'always', label: 'Always' },
	{ value: 'off', label: 'Never' },
];

/**
 * Predictive local echo (browser only — the desktop's terminals are local and
 * never predict). Stored per browser: the right answer depends on this
 * device's connection, not on the workspace.
 */
export function LocalEchoSettingsRow() {
	const mode = useLocalEchoSettings((s) => s.mode);
	const setMode = useLocalEchoSettings((s) => s.setMode);
	return (
		<SettingsFieldRow
			field={null}
			anchor="local-echo"
			label="Show typing before the server answers"
			desc="Helps on a slow connection to the server. “When slow” starts above 80 ms. For this browser only."
		>
			<Choice
				label="Show typing before the server answers"
				value={mode}
				options={OPTIONS}
				onChange={setMode}
			/>
		</SettingsFieldRow>
	);
}
