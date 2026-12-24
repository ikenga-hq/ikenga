// "Claude terminals": whether those started from now on ask first.

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { personOnly } from '@/lib/person-only';
import { writeSettingsField } from '@/lib/settings/client';
import { currentShare } from '@/lib/transport';
import { Choice, errorText, SettingsRow } from '@/shell/settings/section';
import { useClaudeTerminalsAsk } from '@/terminal/claude-asks';

const FIELD = 'engines.claudeTerminalsAsk';

export function ClaudeAsksRow() {
	const setting = useClaudeTerminalsAsk();
	const queryClient = useQueryClient();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	if (currentShare()) return null;

	async function change(asks: boolean) {
		setSaving(true);
		setError(null);
		try {
			await writeSettingsField({ scope: 'personal', field: FIELD, value: asks });
		} catch (e) {
			setError(`Couldn’t save that: ${errorText(e)}`);
		}
		await queryClient.invalidateQueries({ queryKey: ['settings', 'file'] });
		setSaving(false);
	}

	return (
		<SettingsRow
			anchor={FIELD}
			label="Claude terminals"
			desc={
				<>
					{setting.data === undefined
						? null
						: setting.data
							? 'Claude asks as your own Claude settings say. What you have allowed there isn’t asked again. '
							: 'Claude runs commands and changes files without asking you. '}
					For Claude terminals you start from now on. Running ones stay as they are.
					{error && (
						<span role="alert" className="block text-[var(--danger-text)]">
							{error}
						</span>
					)}
				</>
			}
		>
			{setting.isError ? (
				<div className="flex flex-col items-end gap-1">
					<span role="alert" className="text-xs text-[var(--danger-text)]">
						Couldn’t read this setting. Until it can be read, they ask first.
					</span>
					<Button size="sm" variant="outline" onClick={() => void setting.refetch()}>
						Try again
					</Button>
				</div>
			) : (
				<div {...personOnly}>
					<Choice
						label="Claude terminals"
						value={setting.data === undefined ? null : setting.data ? 'asks' : 'without'}
						disabled={saving || setting.data === undefined}
						onChange={(v) => void change(v === 'asks')}
						options={[
							{ value: 'without', label: 'Works without asking' },
							{ value: 'asks', label: 'Asks first' },
						]}
					/>
				</div>
			)}
		</SettingsRow>
	);
}
