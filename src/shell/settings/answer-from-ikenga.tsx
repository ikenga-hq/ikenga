// Whether a terminal's permission requests can be answered from the app too.
// One switch for every terminal; the terminal's own question always stays.

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { settingsGet, settingsSet } from '@/lib/tauri-cmd';
import { errorText, SettingsRow } from '@/shell/settings/section';

/** `ANSWER_KEY` in `src-tauri/src/server/shared/hook_settings.rs`. */
const ANSWER_KEY = 'permissions.answer_from_ikenga';

export function AnswerFromIkenga() {
	const setting = useQuery({
		queryKey: ['settings', 'permissions', 'answer-from-ikenga'],
		retry: false,
		queryFn: async () => {
			const value = await settingsGet(ANSWER_KEY);
			return value === 'true' || value === '1';
		},
	});
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function change(on: boolean) {
		setSaving(true);
		setError(null);
		try {
			await settingsSet(ANSWER_KEY, on ? 'true' : 'false');
		} catch (e) {
			setError(`Couldn’t save that: ${errorText(e)}`);
		}
		await setting.refetch();
		setSaving(false);
	}

	return (
		<SettingsRow
			anchor="answer-from-ikenga"
			label="Answer from Ikenga"
			desc={
				<>
					When Claude asks for permission in a terminal, Allow and Deny also appear in Needs you, on
					Home and beside the session. If you don’t answer in 5 minutes, the question stays in the
					terminal. Nothing is allowed for you.
					{error && (
						<span role="alert" className="block text-[var(--danger-text)]">
							{error}
						</span>
					)}
				</>
			}
		>
			{setting.isError ? (
				<div className="flex flex-wrap items-center gap-3">
					<span role="alert" className="text-xs text-[var(--danger-text)]">
						Couldn’t read this setting: {errorText(setting.error)}
					</span>
					<Button size="sm" variant="outline" onClick={() => void setting.refetch()}>
						Try again
					</Button>
				</div>
			) : setting.data === undefined ? (
				<span role="status" className="text-xs text-muted-foreground">
					Reading…
				</span>
			) : (
				<Switch
					aria-label="Answer from Ikenga"
					checked={setting.data}
					disabled={saving}
					onCheckedChange={(on) => void change(on)}
				/>
			)}
		</SettingsRow>
	);
}
