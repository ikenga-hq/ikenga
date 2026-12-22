// Settings › Services: everything Ikenga can talk to, what uses it, and
// whether it is set up. Read from the secrets' names and installed packages.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';

import { Button } from '@/components/ui/button';
import { findConnector } from '@/lib/onboarding/connectors';
import { useInstalledManifests } from '@/lib/onboarding/use-installed-manifests';
import { vaultStatusQueryOptions } from '@/lib/queries/secrets';
import { type DetectedAgent, detectAgents, secretsListKeys } from '@/lib/tauri-cmd';
import { useUnlockSheet } from '@/shell/secrets/unlock-sheet';
import {
	errorText,
	SettingsBody,
	SettingsCard,
	SettingsFailed,
	SettingsLoading,
	SettingsRow,
	State,
} from '@/shell/settings/section';
import { IykeToolsRow } from './-components/iyke-tools-row';
import { SenderVaultSection } from './-components/sender-vault';
import { ServiceDialog } from './-components/service-dialog';
import {
	listNames,
	type ServiceState,
	type ServiceView,
	serviceViews,
} from './-components/services-model';

/** Also what `iyke query-cache` reads the state from. */
const FACTS_KEY = ['settings', 'services', 'facts'] as const;

function useServices() {
	const installed = useInstalledManifests();
	const vault = useQuery(vaultStatusQueryOptions());
	const locked = vault.data?.available === true && vault.data.locked === true;
	const facts = useQuery({
		queryKey: [...FACTS_KEY, vault.data?.available ?? null, locked],
		enabled: !vault.isLoading,
		staleTime: 15_000,
		queryFn: async () => {
			const why = vault.error
				? errorText(vault.error)
				: vault.data?.available !== true
					? (vault.data?.error ?? 'secrets aren’t available here')
					: locked
						? 'your secrets are locked'
						: null;
			const [keys, supabase] = await Promise.all([
				why
					? { value: null, why }
					: secretsListKeys().then(
							(value) => ({ value, why: null }),
							(e) => ({ value: null, why: errorText(e) })
						),
				findConnector('supabase')
					?.status()
					.then(
						(value) => ({ value, why: null }),
						(e) => ({ value: null, why: errorText(e) })
					) ?? { value: null, why: null },
			]);
			return {
				keys: keys.value,
				keysWhy: keys.why,
				supabase: supabase.value,
				supabaseWhy: supabase.why,
			};
		},
	});
	const views = useMemo(
		() =>
			installed.data && facts.data
				? serviceViews({ installed: installed.data, ...facts.data })
				: null,
		[installed.data, facts.data]
	);
	return {
		views,
		loading: installed.isLoading || vault.isLoading || facts.isLoading,
		error: installed.error ?? facts.error,
		retry: () => {
			void installed.refetch();
			void facts.refetch();
		},
		locked,
		readOnly: vault.data?.available === true && vault.data.writable === false,
	};
}

const CHIP: Record<ServiceState, { tone: 'live' | 'needs' | 'quiet'; text: string }> = {
	set_up: { tone: 'live', text: 'Set up' },
	key_missing: { tone: 'needs', text: 'Key missing' },
	not_used: { tone: 'quiet', text: 'Not used' },
	unknown: { tone: 'quiet', text: 'Couldn’t tell' },
};

function ServicesPage() {
	const services = useServices();
	const unlock = useUnlockSheet();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState<ServiceView | null>(null);
	const of = (...states: ServiceState[]) =>
		(services.views ?? []).filter((v) => states.includes(v.state));
	const needs = of('key_missing', 'unknown');
	const ready = of('set_up');
	const unused = of('not_used');
	const row = (view: ServiceView) => (
		<ServiceRow
			key={view.def.id}
			view={view}
			canChange={!services.readOnly && !services.locked}
			onOpen={() => setOpen(view)}
		/>
	);

	return (
		<SettingsBody>
			<div data-setting="services" className="flex flex-col gap-6">
				{services.loading && (
					<SettingsCard title="Services">
						<SettingsLoading label="Reading your services…" />
					</SettingsCard>
				)}
				{!services.loading && !services.views && (
					<SettingsCard title="Services">
						<SettingsFailed
							what="Couldn’t read your installed packages, so what they need can’t be listed"
							why={services.error ? errorText(services.error) : null}
							onRetry={services.retry}
						/>
					</SettingsCard>
				)}
				{services.views && services.locked && (
					<SettingsCard title="Secrets are locked">
						<SettingsRow
							label="Some of these can’t be checked"
							desc="Unlock your secrets to see which keys are saved, and to change them."
						>
							<Button size="sm" onClick={() => unlock.open('unlock')}>
								Unlock
							</Button>
						</SettingsRow>
					</SettingsCard>
				)}
				{services.views && services.readOnly && (
					<p className="m-0 text-xs text-muted-foreground">
						Keys can’t be changed from here. Whoever runs this server sets them.
					</p>
				)}
				{needs.length > 0 && (
					<SettingsCard title="Needs setup" desc="Something installed is waiting on these.">
						{needs.map(row)}
					</SettingsCard>
				)}
				{ready.length > 0 && (
					<SettingsCard
						title="Set up"
						desc="Whether each key still works isn’t checked. Keys stay in Secrets."
						aside={
							<Button asChild variant="ghost" size="sm">
								<Link to="/settings/secrets">Open Secrets</Link>
							</Button>
						}
					>
						{ready.map(row)}
					</SettingsCard>
				)}
				{unused.length > 0 && (
					<SettingsCard title="Not used" desc="Nothing installed needs these yet.">
						{unused.map(row)}
					</SettingsCard>
				)}
			</div>
			<SettingsCard title="Agents" desc="How sessions reach this app, and how it reaches them.">
				<AgentRows />
				<IykeToolsRow />
			</SettingsCard>
			<SenderVaultSection />
			{open && (
				<ServiceDialog
					view={open}
					onClose={() => setOpen(null)}
					onSaved={() => {
						void queryClient.invalidateQueries({ queryKey: FACTS_KEY });
						void queryClient.invalidateQueries({ queryKey: ['secrets'] });
					}}
				/>
			)}
		</SettingsBody>
	);
}

function ServiceRow({
	view,
	canChange,
	onOpen,
}: {
	view: ServiceView;
	canChange: boolean;
	onOpen: () => void;
}) {
	const { def, state, usedBy } = view;
	const chip = CHIP[state];
	const more =
		state === 'unknown'
			? `Couldn’t check: ${view.why ?? 'no reason given'}`
			: state === 'key_missing' && view.saved && view.missing.length > 0
				? `Still missing: ${listNames(view.missing)}`
				: null;
	return (
		<SettingsRow
			label={def.name}
			desc={
				<span data-service={def.id} data-state={state}>
					{def.does}
					{usedBy.length > 0 && ` · used by ${listNames(usedBy)}`}
					{state === 'set_up' && usedBy.length === 0 && ' · nothing installed uses it'}
					{more && <span className="block">{more}</span>}
				</span>
			}
		>
			<div className="flex items-center gap-3">
				<State tone={chip.tone}>{chip.text}</State>
				{canChange && (
					<Button variant="outline" size="sm" onClick={onOpen}>
						{state === 'set_up' ? 'Manage' : 'Set up'}
						<span className="sr-only"> {def.name}</span>
					</Button>
				)}
			</div>
		</SettingsRow>
	);
}

function AgentRows() {
	const agents = useQuery<DetectedAgent[]>({
		queryKey: ['settings', 'agent', 'detect'],
		queryFn: detectAgents,
		refetchOnWindowFocus: false,
	});
	if (agents.isLoading) return <SettingsLoading label="Looking for engines…" />;
	if (agents.isError) {
		return (
			<SettingsFailed
				what="Couldn’t look for engines"
				why={errorText(agents.error)}
				onRetry={() => void agents.refetch()}
			/>
		);
	}
	const found = agents.data ?? [];
	const text = (a: DetectedAgent) =>
		a.unavailable
			? 'couldn’t be checked'
			: a.authed === true
				? 'signed in'
				: a.authed === false
					? 'nobody is signed in'
					: 'sign-in unknown';
	return (
		<SettingsRow
			label="Engines"
			desc={
				found.length > 0
					? found.map((a) => `${a.display}: ${text(a)}`).join(' · ')
					: 'None found on this computer.'
			}
		>
			<Button asChild variant="outline" size="sm">
				<Link to="/settings/engines">Open Engines</Link>
			</Button>
		</SettingsRow>
	);
}

export const Route = createFileRoute('/settings/services')({
	component: ServicesPage,
});
