// "Talk to Claude in a conversation" (`workspace.conversations`): personal,
// off by default (docs/chat/spec.md §11).

import { useState } from 'react';

import { Switch } from '@/components/ui/switch';
import { writeSettingsField } from '@/lib/settings/client';
import { CONVERSATIONS_FIELD, setConversationsEnabled } from '@/shell/conversations/store';
import { SettingsFieldRow, useSettingsSection } from '@/shell/settings/field';
import { errorText, SettingsCard } from '@/shell/settings/section';

export function ConversationsSwitch() {
	const { result, refresh } = useSettingsSection();
	const saved = result?.effective?.workspace?.conversations === true;
	const [error, setError] = useState<string | null>(null);

	async function setEnabled(value: boolean) {
		setError(null);
		try {
			await writeSettingsField({ scope: 'personal', field: CONVERSATIONS_FIELD, value });
			setConversationsEnabled(value);
		} catch (e) {
			setError(errorText(e));
		}
		refresh();
	}

	return (
		<SettingsCard title="Conversations">
			<SettingsFieldRow
				field={CONVERSATIONS_FIELD}
				label="Talk to Claude in a conversation"
				desc="Read and answer Claude in a conversation instead of a terminal, here and on your phone. Claude keeps working when you close it. Turning this off hides your conversations and deletes nothing. The same in every project."
			>
				<Switch
					aria-label="Talk to Claude in a conversation"
					checked={saved}
					disabled={!result}
					onCheckedChange={(v) => void setEnabled(v)}
				/>
			</SettingsFieldRow>
			{error && (
				<p role="alert" className="m-0 px-4 py-2 text-xs text-[var(--danger-text)]">
					Couldn’t save this: {error}
				</p>
			)}
		</SettingsCard>
	);
}
