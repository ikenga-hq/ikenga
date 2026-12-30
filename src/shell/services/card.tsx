// GitHub on the Access page: how it is, and the way to its own page.

import { Link } from '@tanstack/react-router';

import { refusal } from '@/lib/ai-accounts';
import { useServices } from '@/lib/queries/services';
import { grantWords } from '@/lib/services';
import type { Services } from '@/lib/tauri-cmd';
import { LINK_BUTTON } from '@/shell/people/parts';
import {
	SettingsCard,
	SettingsFailed,
	SettingsLoading,
	SettingsRow,
	State,
} from '@/shell/settings/section';

function state({ key, asks }: Services) {
	const waiting = asks.filter((a) => a.state === 'waiting' && a.can_answer).length;
	if (!key) return <State tone="quiet">Not connected</State>;
	if (key.state === 'refused') return <State tone="failed">Key turned down</State>;
	if (waiting > 0) return <State tone="needs">{waiting} waiting for you</State>;
	return key.state === 'working' ? (
		<State tone="live">Connected</State>
	) : (
		<State tone="needs">Couldn’t reach GitHub</State>
	);
}

function words(data: Services): string {
	if (!data.key) {
		return data.can_manage
			? 'Connect it once, then choose which people and agents can use it.'
			: 'The owner can connect it, and give you access.';
	}
	if (!data.can_manage)
		return data.me ? `You: ${grantWords(data.me)}` : 'You have no access. You can ask for it.';
	const live = data.grants.filter((g) => !g.ended);
	const people = live.filter((g) => g.scope === 'person').length;
	const agents = live.length - people;
	return live.length === 0
		? 'Only you can use it so far.'
		: `You, ${people} ${people === 1 ? 'other person' : 'other people'} and ${agents} ${agents === 1 ? 'agent' : 'agents'} can use it.`;
}

export function GithubCard() {
	const services = useServices();
	const { data } = services;
	if (data && !data.available) return null;
	return (
		<SettingsCard title="Shared through Ikenga" anchor="access-github">
			{data ? (
				<SettingsRow label="GitHub" desc={words(data)}>
					<div className="flex flex-wrap items-center gap-3">
						{state(data)}
						<Link to="/settings/access" search={{ service: 'github' }} className={LINK_BUTTON}>
							Open GitHub
						</Link>
					</div>
				</SettingsRow>
			) : services.isPending ? (
				<SettingsLoading label="Reading who can use GitHub…" />
			) : (
				<SettingsFailed
					what="Couldn’t read who can use GitHub"
					why={refusal(services.error).message}
					onRetry={() => void services.refetch()}
				/>
			)}
		</SettingsCard>
	);
}
