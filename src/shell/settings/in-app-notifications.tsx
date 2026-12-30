// What is listed under Needs you. The bell's "Mute a kind" menu is the same
// setting (`workspace.notifications.mutedKinds`).

import { useQuery } from '@tanstack/react-query';

import { Switch } from '@/components/ui/switch';
import {
	notificationsMuteStateQueryOptions,
	useSetNotificationKindMuted,
} from '@/lib/queries/notifications';
import type { NotificationKind } from '@/lib/tauri-cmd';
import {
	errorText,
	SettingsCard,
	SettingsFailed,
	SettingsLoading,
	SettingsRow,
} from '@/shell/settings/section';

const KINDS: ReadonlyArray<{ kind: NotificationKind; label: string; desc: string }> = [
	{ kind: 'run_failed', label: 'A run failed', desc: 'It stopped with an error.' },
	{ kind: 'run_finished', label: 'A run finished', desc: 'It ended without a problem.' },
	{ kind: 'system', label: 'Something on this computer needs fixing', desc: 'Such as no network.' },
	{ kind: 'invite', label: 'Invites', desc: 'Someone invited you, or joined.' },
	{ kind: 'update', label: 'Updates', desc: 'A newer Ikenga or package is ready.' },
];

export function InAppNotifications() {
	const state = useQuery(notificationsMuteStateQueryOptions());
	const change = useSetNotificationKindMuted();
	const muted = state.data?.muted;
	return (
		<SettingsCard title="In Ikenga" anchor="in-app" desc="What is listed under Needs you.">
			<SettingsRow
				label="Permission and spending requests, and blocked actions"
				desc="An agent is waiting for you, or was stopped."
			>
				<span className="text-xs text-muted-foreground">Always shown</span>
			</SettingsRow>
			{state.isLoading && <SettingsLoading label="Reading what is shown…" />}
			{state.isError && (
				<SettingsFailed
					what="Couldn’t read what is shown"
					why={errorText(state.error)}
					onRetry={() => void state.refetch()}
				/>
			)}
			{muted &&
				KINDS.map(({ kind, label, desc }) => (
					<SettingsRow key={kind} label={label} desc={desc}>
						<Switch
							aria-label={label}
							data-show-kind={kind}
							checked={!muted.includes(kind)}
							disabled={change.isPending}
							onCheckedChange={(on) => change.mutate({ kind, muted: !on })}
						/>
					</SettingsRow>
				))}
			{change.isError && (
				<p role="alert" className="m-0 px-4 py-2 text-xs text-[var(--danger-text)]">
					Couldn’t save that: {errorText(change.error)}
				</p>
			)}
		</SettingsCard>
	);
}
