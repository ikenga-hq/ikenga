// Settings › Access, on a person's own computer: which services have a key,
// which AI accounts are signed in, what each agent and package can use, and
// when keys were used. A server with accounts has its own page
// (`access-server-page`). With a `service`, only what is about that one.
//
// - It only shows. The buttons lead to the pages that change things.
// - Names, never values: nothing here reads a key.
// - What couldn't be read says so; it is never shown as "no".

import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
	type AccessOverview,
	accessOverview,
	type KeyLastUse,
	parseAccessError,
} from '@/lib/access/client';
import { findConnector } from '@/lib/onboarding/connectors';
import { useShellStore } from '@/lib/shell/shell-store';
import { isBrowserHost } from '@/lib/transport';
import { AgentsCard } from '@/shell/agents/card';
import { Note, whyFailed } from '@/shell/people/parts';
import { ago } from '@/shell/people/when';
import { useUnlockSheet } from '@/shell/secrets/unlock-sheet';
import {
	errorText,
	SettingsBody,
	SettingsCard,
	SettingsEmpty,
	SettingsFailed,
	SettingsLoading,
	SettingsRow,
	State,
} from '@/shell/settings/section';
import { AccessGrid } from './access-grid';
import {
	type AccessRow,
	type AccessService,
	type AccessView,
	accessView,
	agentWords,
	can,
	isServer,
	lastUse,
	type Names,
	placeWords,
} from './access-model';
import { AccessPanel, type Opened } from './access-panel';
import { Accounts, KeyLog, LogLink, useKeyLog } from './access-parts';
import { ServerAccessPage } from './access-server-page';
import { OpenService, ServiceHead } from './access-service';
import { listNames } from './services-model';

/** Also what `iyke query-cache` reads the state from. */
const OVERVIEW_KEY = ['settings', 'access', 'overview'] as const;

export function AccessPage({ service }: { service?: string }) {
	return isBrowserHost() ? <InBrowser service={service} /> : <OwnComputer service={service} />;
}

/** A server with accounts answers for itself; a computer of one's own only in
 *  its app. */
function InBrowser({ service }: { service?: string }) {
	const overview = useQuery({
		queryKey: OVERVIEW_KEY,
		queryFn: accessOverview,
		staleTime: 15_000,
		retry: (n, e) => n < 1 && !onlyInApp(e),
	});
	if (overview.data && isServer(overview.data)) {
		return <ServerAccessPage facts={overview.data} service={service} />;
	}
	if (overview.isError && onlyInApp(overview.error)) return <NotHereYet />;
	return (
		<SettingsBody>
			{service && <ServiceHead service={service} />}
			<SettingsCard title="Services" anchor="access-services">
				{overview.isError ? (
					<SettingsFailed
						what="Couldn’t read who can use what"
						why={whyFailed(parseAccessError(overview.error))}
						onRetry={() => void overview.refetch()}
					/>
				) : (
					<SettingsLoading label="Reading keys and agents…" />
				)}
			</SettingsCard>
		</SettingsBody>
	);
}

const onlyInApp = (e: unknown) => parseAccessError(e).code === 'requires_t1';

function NotHereYet() {
	return (
		<SettingsBody>
			<div data-setting="access-services" data-access="not-here" className="flex flex-col gap-6">
				<Note tone="info" title="Access isn’t here yet">
					For a computer of your own, this page works in the Ikenga app on that computer. In a
					browser, Services shows what is set up, and Secrets shows the names of your own keys.
				</Note>
			</div>
		</SettingsBody>
	);
}

function OwnComputer({ service }: { service?: string }) {
	const overview = useQuery({
		queryKey: OVERVIEW_KEY,
		queryFn: async () => {
			const [facts, supabase] = await Promise.all([
				accessOverview().then((f) => {
					if (isServer(f)) throw new Error('This app got the answer of a server.');
					return f;
				}),
				// Its address and public key are kept with the settings.
				findConnector('supabase')
					?.status()
					.then(
						(s) => s !== 'not_configured',
						() => null
					) ?? null,
			]);
			return { facts, supabase };
		},
		staleTime: 15_000,
	});
	const log = useKeyLog();
	const last = log.data?.last;
	const projects = useShellStore((s) => s.projects);
	const facts = overview.data?.facts;
	const supabase = overview.data?.supabase;
	const view = useMemo(() => {
		const all = facts ? accessView(facts, last ?? [], supabase === true) : null;
		return all && service
			? { ...all, services: all.services.filter((s) => s.id === service), unused: [] }
			: all;
	}, [facts, last, supabase, service]);
	const names = useMemo<Names>(
		() => ({
			project: (id) => projects.find((p) => p.id === id)?.display_name ?? null,
			pkg: (id) => facts?.packages.find((p) => p.id === id)?.name ?? null,
		}),
		[projects, facts]
	);
	const [open, setOpen] = useState<Opened | null>(null);

	return (
		<SettingsBody>
			{service && <ServiceHead service={service} />}
			{facts?.locked && <Locked />}
			<div data-setting="access-services" className="flex flex-col gap-6">
				{facts && view ? (
					<Services view={view} facts={facts} names={names} last={last ?? null} service={service} />
				) : (
					<SettingsCard title="Services">
						{overview.isError ? (
							<SettingsFailed
								what="Couldn’t read what your agents and packages can use"
								why={errorText(overview.error)}
								onRetry={() => void overview.refetch()}
							/>
						) : (
							<SettingsLoading label="Reading your keys and packages…" />
						)}
					</SettingsCard>
				)}
				{supabase === null && facts && (!service || service === 'supabase') && (
					<p className="m-0 text-xs text-muted-foreground">
						Couldn’t check whether Supabase is set up. Services says why.
					</p>
				)}
				{!service && <Accounts />}
			</div>
			{!service && <AgentsCard />}
			<SettingsCard
				title="Who can use what"
				anchor="access-grid"
				desc="Pick one to see why. This page only shows; it changes nothing."
				flush={view !== null && view.services.length > 0}
			>
				{view && facts ? (
					view.services.length > 0 ? (
						<AccessGrid
							rows={view.rows.map(withSub)}
							services={view.services}
							can={can}
							onOpen={(row, service, from) => setOpen({ row, service, from })}
						/>
					) : (
						<SettingsEmpty title="Nothing to show yet">
							{service
								? 'No key of this is saved here, and no package asks for one.'
								: 'Once a key is saved, or a package asks for one, it shows here.'}
						</SettingsEmpty>
					)
				) : overview.isError ? (
					<SettingsEmpty title="Couldn’t tell" />
				) : (
					<SettingsLoading label="Reading what they can use…" />
				)}
			</SettingsCard>
			{view && facts && <Fine view={view} facts={facts} />}
			{service ? <LogLink /> : <KeyLog log={log} names={names} />}
			{open && view && (
				<AccessPanel
					opened={open}
					last={last ?? null}
					locked={facts?.locked === true}
					names={names}
					onClose={() => setOpen(null)}
				/>
			)}
		</SettingsBody>
	);
}

const withSub = (row: AccessRow) => ({
	...row,
	sub:
		row.kind === 'you'
			? 'On this computer'
			: row.kind === 'package'
				? 'Package'
				: agentWords(row.projects),
});

function Locked() {
	const unlock = useUnlockSheet();
	return (
		<SettingsCard title="Secrets are locked">
			<SettingsRow
				label="Ikenga can’t give out your keys until you unlock them"
				desc="You still see their names here, and who could use them."
			>
				<Button size="sm" onClick={() => unlock.open('unlock')}>
					Unlock
				</Button>
			</SettingsRow>
		</SettingsCard>
	);
}

function Services({
	view,
	facts,
	names,
	last,
	service,
}: {
	view: AccessView;
	facts: AccessOverview;
	names: Names;
	last: readonly KeyLastUse[] | null;
	service?: string;
}) {
	const saved = service ? view.services.reduce((n, s) => n + s.keys.length, 0) : facts.keys.length;
	return (
		<SettingsCard
			title={service ? 'Keys' : 'Services'}
			desc={
				saved > 0
					? `${saved} saved ${saved === 1 ? 'key' : 'keys'}. Whether each one still works isn’t checked.`
					: undefined
			}
			aside={
				<>
					<Button asChild variant="ghost" size="sm">
						<Link to="/settings/services">Open Services</Link>
					</Button>
					<Button asChild variant="ghost" size="sm">
						<Link to="/settings/secrets">Open Secrets</Link>
					</Button>
				</>
			}
		>
			{view.services.map((s) => (
				<ServiceRow
					key={s.id}
					service={s}
					view={view}
					facts={facts}
					names={names}
					last={last}
					alone={service !== undefined}
				/>
			))}
			{view.services.length === 0 && (
				<SettingsRow label="No keys yet" desc="Save one in Services, and see here what can use it.">
					<Button asChild size="sm">
						<Link to="/settings/services">Set up a service</Link>
					</Button>
				</SettingsRow>
			)}
			{view.services.length > 0 && view.unused.length > 0 && (
				<p className="m-0 px-4 py-3 text-xs leading-relaxed text-muted-foreground">
					Not set up, and nothing asks for {view.unused.length === 1 ? 'it' : 'them'}:{' '}
					{listNames(view.unused)}.
				</p>
			)}
		</SettingsCard>
	);
}

function ServiceRow({
	service,
	view,
	facts,
	names,
	last,
	alone,
}: {
	service: AccessService;
	view: AccessView;
	facts: AccessOverview;
	names: Names;
	last: readonly KeyLastUse[] | null;
	/** On the page of this service. */
	alone: boolean;
}) {
	const { keys, inSettings, lastUsed } = service;
	const packages = view.rows.filter((r) => r.kind === 'package');
	const using = packages.filter((r) => can(r, service) === 'can').map((r) => r.name);
	const waiting = packages.filter((r) => can(r, service) === 'missing').map((r) => r.name);
	const has = keys.length > 0 || inSettings;
	const agents = keys.length > 0 && facts.agents.length > 0 ? 'your agents if they ask' : null;
	const who = using.length > 0 && agents ? `${using.join(', ')}, and ${agents}` : agents;
	return (
		<SettingsRow
			label={service.name}
			desc={
				<ul className="m-0 flex list-none flex-col gap-0.5 p-0" data-service={service.id}>
					{keys.map((k) => {
						const at = last ? lastUse(last, k) : null;
						return (
							<li key={`${k.scope}:${k.scopeId}:${k.name}`}>
								<span className="font-mono text-foreground">{k.name}</span>
								{' · '}
								{placeWords(k, names)}
								{keys.length > 1 && at !== null && `, last used ${ago(at, Date.now())}`}
							</li>
						);
					})}
					{inSettings && <li>Address and public key, kept with the settings</li>}
					{(who || using.length > 0) && <li>Can use it: {who ?? listNames(using)}</li>}
					{waiting.length > 0 && <li>Waiting for a key: {listNames(waiting)}</li>}
				</ul>
			}
		>
			<div className="flex items-center gap-3">
				<div className="flex flex-col items-start gap-1 sm:items-end">
					{!has ? (
						waiting.length > 0 ? (
							<State tone="needs">Key missing</State>
						) : (
							<State tone="quiet">No key saved</State>
						)
					) : facts.locked && keys.length > 0 ? (
						<State tone="quiet">Locked</State>
					) : (
						<State tone="live">Saved</State>
					)}
					{keys.length > 0 && last && (
						<span className="text-xs text-muted-foreground">
							{lastUsed === null ? 'No use recorded yet' : `Last used ${ago(lastUsed, Date.now())}`}
						</span>
					)}
				</div>
				{!alone && <OpenService id={service.id} name={service.name} />}
			</div>
		</SettingsRow>
	);
}

/** What the grid can't show, in words. */
function Fine({ view, facts }: { view: AccessView; facts: AccessOverview }) {
	return (
		<Note tone="info" title="Agents here run as you">
			<p className="m-0">
				So any of them can ask Ikenga for any saved key, and can open the files that you can open.
				This shows keys that Ikenga gives out. You and your agents can also sign in to services
				without it.
			</p>
			{view.without.length > 0 && (
				<p className="m-0 pt-1">Packages that ask for no key: {listNames(view.without)}.</p>
			)}
			{facts.unread.length > 0 && (
				<p className="m-0 pt-1">
					Couldn’t read {listNames(facts.unread)}, so what{' '}
					{facts.unread.length === 1 ? 'it asks' : 'they ask'} for isn’t here.
				</p>
			)}
		</Note>
	);
}
