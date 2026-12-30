// Settings › Access, on a person's own computer: which services have a key,
// which AI accounts are signed in, what each agent and package can use, and
// when keys were used.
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
	accessKeyLog,
	accessOverview,
	type KeyLastUse,
	parseAccessError,
} from '@/lib/access/client';
import { findConnector } from '@/lib/onboarding/connectors';
import { useShellStore } from '@/lib/shell/shell-store';
import { type DetectedAgent, detectAgents } from '@/lib/tauri-cmd';
import { isBrowserHost } from '@/lib/transport';
import { type AuditRow, whenLabel } from '@/shell/people/audit-model';
import { inWords } from '@/shell/people/audit-words';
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
	type AccessService,
	type AccessView,
	accessView,
	can,
	lastUse,
	type Names,
	placeWords,
} from './access-model';
import { AccessPanel, type Opened } from './access-panel';
import { listNames } from './services-model';

/** Also what `iyke query-cache` reads the state from. */
const OVERVIEW_KEY = ['settings', 'access', 'overview'] as const;
const LOG_KEY = ['settings', 'access', 'log'] as const;
const NEWEST = 8;

export function AccessPage() {
	if (isBrowserHost()) return <NotHereYet />;
	return <OwnComputer />;
}

function NotHereYet() {
	return (
		<SettingsBody>
			<div data-setting="access-services" data-access="not-here" className="flex flex-col gap-6">
				<Note tone="info" title="Access isn’t here yet">
					This page works in the Ikenga app on a computer for now. In a browser, Services shows what
					is set up, and Secrets shows the names of your own keys.
				</Note>
			</div>
		</SettingsBody>
	);
}

function OwnComputer() {
	const overview = useQuery({
		queryKey: OVERVIEW_KEY,
		queryFn: async () => {
			const [facts, supabase] = await Promise.all([
				accessOverview(),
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
	const log = useQuery({
		queryKey: LOG_KEY,
		queryFn: () => accessKeyLog(undefined, NEWEST),
		staleTime: 15_000,
	});
	const last = log.data?.last;
	const projects = useShellStore((s) => s.projects);
	const facts = overview.data?.facts;
	const supabase = overview.data?.supabase;
	const view = useMemo(
		() => (facts ? accessView(facts, last ?? [], supabase === true) : null),
		[facts, last, supabase]
	);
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
			{facts?.locked && <Locked />}
			<div data-setting="access-services" className="flex flex-col gap-6">
				{facts && view ? (
					<Services view={view} facts={facts} names={names} last={last ?? null} />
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
				{supabase === null && facts && (
					<p className="m-0 text-xs text-muted-foreground">
						Couldn’t check whether Supabase is set up. Services says why.
					</p>
				)}
				<Accounts />
			</div>
			<SettingsCard
				title="Who can use what"
				anchor="access-grid"
				desc="Pick one to see why. This page only shows; it changes nothing."
				flush={view !== null && view.services.length > 0}
			>
				{view && facts ? (
					view.services.length > 0 ? (
						<AccessGrid view={view} onOpen={setOpen} />
					) : (
						<SettingsEmpty title="Nothing to show yet">
							Once a key is saved, or a package asks for one, it shows here.
						</SettingsEmpty>
					)
				) : overview.isError ? (
					<SettingsEmpty title="Couldn’t tell" />
				) : (
					<SettingsLoading label="Reading what they can use…" />
				)}
			</SettingsCard>
			{view && facts && <Fine view={view} facts={facts} />}
			<KeyLog log={log} names={names} />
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
}: {
	view: AccessView;
	facts: AccessOverview;
	names: Names;
	last: readonly KeyLastUse[] | null;
}) {
	const saved = facts.keys.length;
	return (
		<SettingsCard
			title="Services"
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
				<ServiceRow key={s.id} service={s} view={view} facts={facts} names={names} last={last} />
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
}: {
	service: AccessService;
	view: AccessView;
	facts: AccessOverview;
	names: Names;
	last: readonly KeyLastUse[] | null;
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
		</SettingsRow>
	);
}

function Accounts() {
	const engines = useQuery<DetectedAgent[]>({
		// The one Services reads too.
		queryKey: ['settings', 'agent', 'detect'],
		queryFn: detectAgents,
		refetchOnWindowFocus: false,
	});
	return (
		<SettingsCard
			title="AI accounts"
			desc="Each engine signs in by itself, as you."
			aside={
				<Button asChild variant="ghost" size="sm">
					<Link to="/settings/engines">Open Engines</Link>
				</Button>
			}
		>
			{engines.isLoading && <SettingsLoading label="Looking for engines…" />}
			{engines.isError && (
				<SettingsFailed
					what="Couldn’t look for engines"
					why={errorText(engines.error)}
					onRetry={() => void engines.refetch()}
				/>
			)}
			{engines.data?.length === 0 && <SettingsEmpty title="No engines found on this computer" />}
			{engines.data?.map((e) => (
				<SettingsRow key={e.id} label={e.display} desc={accountWords(e)}>
					{e.unavailable || e.authed === null ? (
						<State tone="quiet">Can’t tell</State>
					) : e.authed ? (
						<State tone="live">Signed in</State>
					) : (
						<State tone="needs">Not signed in</State>
					)}
				</SettingsRow>
			))}
		</SettingsCard>
	);
}

function accountWords(e: DetectedAgent): string {
	if (e.unavailable) return `Couldn’t be checked: ${e.unavailable.reason}`;
	if (e.authed === true) return 'Every agent on this engine uses this sign-in.';
	return e.auth_hint ?? 'Ikenga can’t see whether anyone is signed in.';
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

function KeyLog({
	log,
	names,
}: {
	log: {
		data?: { rows: unknown[] };
		isError: boolean;
		error: unknown;
		refetch: () => unknown;
	};
	names: Names;
}) {
	const rows = (log.data?.rows ?? []) as AuditRow[];
	const now = Date.now();
	return (
		<SettingsCard
			title="When keys were used"
			anchor="access-log"
			desc="Uses close together are one entry. A key’s value is never in the log."
			aside={
				<Button asChild variant="ghost" size="sm">
					<Link to="/settings/audit" search={{ kind: 'keys' }}>
						See all in the audit log
					</Link>
				</Button>
			}
		>
			{log.isError ? (
				<SettingsFailed
					what="Couldn’t read when keys were used"
					why={whyFailed(parseAccessError(log.error))}
					onRetry={() => void log.refetch()}
				/>
			) : !log.data ? (
				<SettingsLoading label="Reading the log…" />
			) : rows.length === 0 ? (
				<SettingsEmpty title="Nothing recorded yet">
					Each time a key is used, saved or removed in this app, it shows here.
				</SettingsEmpty>
			) : (
				rows.map((r) => {
					const { what, about } = inWords(r);
					return (
						<SettingsRow
							key={r.seq}
							label={what}
							desc={about ? (names.pkg(about) ?? about) : undefined}
						>
							<time
								dateTime={new Date(r.atMs).toISOString()}
								className="text-xs text-muted-foreground"
							>
								{whenLabel(r.atMs, now)}
							</time>
						</SettingsRow>
					);
				})
			)}
		</SettingsCard>
	);
}
