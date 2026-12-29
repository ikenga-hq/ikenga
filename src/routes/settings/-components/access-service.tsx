// What the page of one service has beside its keys and who can use them: its
// name, the way back, and the key that is shared for it.

import { Link } from '@tanstack/react-router';
import { ArrowLeft } from 'lucide-react';

import { AI_PROVIDERS, AI_SERVICES, refusal } from '@/lib/ai-accounts';
import { useAiAccounts } from '@/lib/queries/ai-accounts';
import type { SharedKey } from '@/lib/tauri-cmd';
import { LINK_BUTTON } from '@/shell/people/parts';
import { SettingsCard, SettingsFailed, SettingsRow, State } from '@/shell/settings/section';

import { KNOWN } from './access-model';

export const serviceName = (id: string): string =>
	KNOWN.find((s) => s.id === id)?.name ?? 'Other keys';

export function ServiceHead({ service }: { service: string }) {
	return (
		<div className="flex flex-wrap items-center gap-x-4 gap-y-2" data-access-service={service}>
			<Link to="/settings/access" search={{}} className={LINK_BUTTON}>
				<ArrowLeft aria-hidden className="mr-1.5 h-3.5 w-3.5" />
				All of Access
			</Link>
			<h2
				className="m-0 text-xl font-semibold text-foreground"
				style={{ fontFamily: 'var(--font-display)' }}
			>
				{serviceName(service)}
			</h2>
		</div>
	);
}

/** The way from a row of the list to the page about it. */
export function OpenService({ id, name }: { id: string; name: string }) {
	return (
		<Link
			to="/settings/access"
			search={{ service: id }}
			className={LINK_BUTTON}
			aria-label={`Open ${name}`}
		>
			Open
		</Link>
	);
}

const STATE = {
	working: <State tone="live">Works</State>,
	refused: <State tone="failed">Turned down</State>,
	unreachable: <State tone="needs">Couldn’t be reached</State>,
} satisfies Record<SharedKey['state'], unknown>;

function reach({ use }: SharedKey): string {
	if (use.kind === 'everyone') return 'Everyone on this server may use it, agents too.';
	const [people, agents] = [use.people.length, use.agents.length];
	return `Chosen for ${people} ${people === 1 ? 'person' : 'people'} and ${agents} ${agents === 1 ? 'agent' : 'agents'}.`;
}

/** Only where a key can be shared, and for the three services that have it. */
export function SharedKeyCard({ service }: { service: string }) {
	const provider = AI_PROVIDERS.find((p) => p === service);
	const accounts = useAiAccounts(provider !== undefined);
	const { data } = accounts;
	if (!provider || accounts.isPending || data?.available === false) return null;
	const ai = AI_SERVICES[provider];
	const key = data?.providers[provider]?.shared ?? null;
	return (
		<SettingsCard title="Shared through Ikenga" anchor="service-shared">
			{!data ? (
				<SettingsFailed
					what="Couldn’t read the shared key"
					why={refusal(accounts.error).message}
					onRetry={() => void accounts.refetch()}
				/>
			) : (
				<SettingsRow
					label={key ? key.name : `No ${ai.key} key is shared${data.can_manage ? '' : ' with you'}`}
					desc={
						key ? (
							<>
								<span className="block">
									Ends in <span className="font-mono text-foreground">{key.last4}</span>.{' '}
									{data.can_manage ? reach(key) : 'You may use it.'}
								</span>
								<span className="block">
									{ai.program} runs on it. Ikenga adds it to each request, so nobody sees it.
								</span>
							</>
						) : (
							`${ai.program} runs on each person’s own sign-in.`
						)
					}
				>
					<div className="flex flex-wrap items-center gap-3">
						{key && STATE[key.state]}
						<Link to="/settings/ai-accounts" className={LINK_BUTTON}>
							Open AI accounts
						</Link>
					</div>
				</SettingsRow>
			)}
		</SettingsCard>
	);
}
