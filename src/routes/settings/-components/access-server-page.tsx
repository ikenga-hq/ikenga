// Settings › Access on a server with accounts. An administrator sees the keys
// set for everyone and for each person, and everyone's agents; anyone else
// sees their own part of it. It only shows.
//
// Nobody's own keys are on anyone else's page, and nothing here says that
// somebody has some. With a `service`, only what is about that one.

import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';

import { Button } from '@/components/ui/button';
import type { KeyLastUse, ServerAccess } from '@/lib/access/client';
import { AgentsCard } from '@/shell/agents/card';
import { Note } from '@/shell/people/parts';
import { ago } from '@/shell/people/when';
import { GithubCard } from '@/shell/services/card';
import {
	SettingsBody,
	SettingsCard,
	SettingsEmpty,
	SettingsRow,
	State,
} from '@/shell/settings/section';
import { AccessGrid } from './access-grid';
import { CAN_WORDS, type Names, packageCan } from './access-model';
import { Key, PanelFrame, WhyPackage } from './access-panel';
import { Accounts, KeyLog, LogLink, useKeyLog } from './access-parts';
import {
	keysFor,
	keysForEveryone,
	lastGiven,
	type ServerRow,
	type ServerService,
	type ServerView,
	serverCan,
	serverView,
	sources,
	unreadable,
	waitingForRestart,
} from './access-server-model';
import { OpenService, ServiceHead, SharedKeyCard } from './access-service';
import { listNames } from './services-model';

const NO_KEY = 'No key';

interface Opened {
	row: ServerRow;
	service: ServerService;
	from: HTMLElement;
}

export function ServerAccessPage({ facts, service }: { facts: ServerAccess; service?: string }) {
	const log = useKeyLog();
	const last = log.data?.last ?? null;
	const view = useMemo(() => {
		const all = serverView(facts, Date.now());
		return service ? { ...all, services: all.services.filter((s) => s.id === service) } : all;
	}, [facts, service]);
	const names = useMemo<Names>(() => {
		const packages = facts.people.find((p) => p.me)?.packages ?? [];
		return {
			project: () => null,
			pkg: (id) => packages.find((p) => p.id === id)?.name ?? null,
		};
	}, [facts]);
	const [open, setOpen] = useState<Opened | null>(null);
	const waiting = waitingForRestart(facts);
	const unread = facts.people.filter((p) => unreadable(facts, p));

	return (
		<SettingsBody>
			{service && <ServiceHead service={service} />}
			{waiting.length > 0 && (
				<Note tone="info" title="Some keys changed on the server">
					{waiting.length === 1 && waiting[0].me
						? 'Your terminals, agents and packages get them when your Ikenga restarts.'
						: `${listNames(waiting.map((p) => (p.me ? 'You' : p.name)))} will have them when their Ikenga restarts. Until then it runs with the ones from before.`}
				</Note>
			)}
			{service ? <SharedKeyCard service={service} /> : <GithubCard />}
			<div data-setting="access-services" data-access={facts.view} className="flex flex-col gap-6">
				<Services view={view} facts={facts} last={last} service={service} />
				{!service && <Accounts here="on this server" />}
			</div>
			{!service && <AgentsCard />}
			<SettingsCard
				title="Who can use what"
				anchor="access-grid"
				desc="Pick one to see why. This page only shows; it changes nothing."
				flush={view.services.length > 0}
			>
				{view.services.length > 0 ? (
					<AccessGrid
						rows={view.rows}
						services={view.services}
						can={(row, service) => serverCan(facts, row, service)}
						none={NO_KEY}
						onOpen={(row, service, from) => setOpen({ row, service, from })}
					/>
				) : (
					<SettingsEmpty title="Nothing to show yet">
						{service
							? 'No key of this is set on the server or saved in your Secrets.'
							: 'Once a key is set on the server, or saved in your Secrets, it shows here.'}
					</SettingsEmpty>
				)}
			</SettingsCard>
			<Fine view={view} facts={facts} unread={unread.map((p) => (p.me ? 'you' : p.name))} />
			{service ? (
				<LogLink />
			) : (
				<KeyLog
					log={log}
					names={names}
					empty="When someone’s Ikenga starts with a key, or a key is set or taken away, it shows here."
				/>
			)}
			{open && (
				<PanelFrame
					title={`${open.row.name} and ${open.service.name}`}
					value={serverCan(facts, open.row, open.service)}
					sub={answer(facts, open)}
					from={open.from}
					links={open.row.kind === 'package' || open.row.person.me}
					onClose={() => setOpen(null)}
				>
					<Why facts={facts} opened={open} last={last} names={names} />
				</PanelFrame>
			)}
		</SettingsBody>
	);
}

function answer(facts: ServerAccess, { row, service }: Opened): string {
	const value =
		row.kind === 'package' ? packageCan(row.pkg, service) : serverCan(facts, row, service);
	return value === 'none' ? NO_KEY : CAN_WORDS[value];
}

function Services({
	view,
	facts,
	last,
	service,
}: {
	view: ServerView;
	facts: ServerAccess;
	last: readonly KeyLastUse[] | null;
	service?: string;
}) {
	return (
		<SettingsCard
			title={service ? 'Keys' : 'Services'}
			desc="Whether each key still works isn’t checked."
			aside={
				<Button asChild variant="ghost" size="sm">
					<Link to="/settings/secrets">Open your Secrets</Link>
				</Button>
			}
		>
			{view.services.map((s) => {
				const given = last
					? s.org
							.filter((k) => k.reach === 'account')
							.map((k) => lastGiven(last, k.name, k.personId))
							.filter((at) => at !== null)
					: [];
				return (
					<SettingsRow
						key={s.id}
						label={s.name}
						desc={
							<ul className="m-0 flex list-none flex-col gap-0.5 p-0" data-service={s.id}>
								{sources(s, facts.people).map((k) => (
									<li key={k.name}>
										<span className="font-mono text-foreground">{k.name}</span>
										{' · '}
										{k.from.join('. ')}
									</li>
								))}
								{s.keys.length === 0 && <li>One of your packages asks for a key of this.</li>}
							</ul>
						}
					>
						<div className="flex items-center gap-3">
							<div className="flex flex-col items-start gap-1 sm:items-end">
								{s.keys.length > 0 ? (
									<State tone="live">Saved</State>
								) : (
									<State tone="needs">Key missing</State>
								)}
								{given.length > 0 && (
									<span className="text-xs text-muted-foreground">
										Last given out {ago(Math.max(...given), Date.now())}
									</span>
								)}
							</div>
							{!service && <OpenService id={s.id} name={s.name} />}
						</div>
					</SettingsRow>
				);
			})}
			{view.services.length === 0 && (
				<SettingsRow
					label="No keys yet"
					desc={
						facts.view === 'all'
							? 'No key is set on the server for everyone or for one person.'
							: 'No key is set for you on the server.'
					}
				/>
			)}
			{facts.ownKeys === null && (
				<p className="m-0 px-4 py-3 text-xs leading-relaxed text-muted-foreground">
					Your own keys can’t be listed now. Your secrets may be locked.
				</p>
			)}
		</SettingsCard>
	);
}

/** What the grid can't show, in words. */
function Fine({
	view,
	facts,
	unread,
}: {
	view: ServerView;
	facts: ServerAccess;
	unread: string[];
}) {
	return (
		<Note
			tone="info"
			title={facts.view === 'all' ? 'Own keys aren’t shown' : 'What administrators see of yours'}
		>
			<p className="m-0">
				{facts.view === 'all'
					? 'Only the keys set on the server are here, and your own. If someone saved a key for themselves, only they see it.'
					: 'They see the keys that are set for you on the server, your agents’ names, and how many projects each agent is in. They don’t see your own keys here. An administrator sees everyone on a device with full control.'}
			</p>
			<p className="m-0 pt-1">
				This shows keys that Ikenga gives out. People can also sign in to services themselves.
			</p>
			{unread.length > 0 && (
				<p className="m-0 pt-1">
					The server couldn’t read which keys are set for {listNames(unread)}. Its own log says why.
				</p>
			)}
			{view.without.length > 0 && (
				<p className="m-0 pt-1">Your packages that ask for no key: {listNames(view.without)}.</p>
			)}
		</Note>
	);
}

function Why({
	facts,
	opened: { row, service },
	last,
	names,
}: {
	facts: ServerAccess;
	opened: Opened;
	last: readonly KeyLastUse[] | null;
	names: Names;
}) {
	if (row.kind === 'package') {
		return <WhyPackage pkg={row.pkg} service={service} last={null} names={names} />;
	}
	const { person } = row;
	const agent = row.kind === 'agent';
	const whom = person.me ? 'you' : person.name;
	if (person.disabled) {
		return <p className="m-0">This account is turned off, so it can’t use any key.</p>;
	}
	const everyone = keysForEveryone(service);
	const account = keysFor(service, person);
	const own = person.me && !agent ? service.own : [];
	const shown = agent ? account : [...everyone, ...account, ...own];
	return (
		<>
			{person.restartNeeded === true && (
				<p className="m-0">
					The keys set for {whom} changed. This is how it is after {person.me ? 'your' : 'their'}{' '}
					Ikenga restarts.
				</p>
			)}
			{agent && account.length > 0 && (
				<p className="m-0">
					{row.name} works for {whom}, so it gets every key that is set for {whom} on the server.
				</p>
			)}
			{!agent &&
				everyone.map((k) => (
					<Key key={`everyone:${k.name}`} name={k.name}>
						<span>Set for everyone on the server</span>
						<span>It works inside the app. Agents and terminals don’t get it.</span>
					</Key>
				))}
			{account.map((k) => {
				const at = last ? lastGiven(last, k.name, person.id) : null;
				return (
					<Key key={`account:${k.name}`} name={k.name}>
						<span>Set for {whom} on the server</span>
						<span>
							{person.me ? 'Your' : 'Their'} terminals, agents and packages get it when{' '}
							{person.me ? 'your' : 'their'} Ikenga starts.
						</span>
						{last && (
							<span>
								{at === null
									? 'Not given out yet, as far as the log goes'
									: `Last given out ${ago(at, Date.now())}`}
							</span>
						)}
					</Key>
				);
			})}
			{own.map((k) => (
				<Key key={`own:${k.scope}:${k.scopeId}:${k.name}`} name={k.name}>
					<span>Your own, saved in your Secrets</span>
					<span>It works inside the app. Your agents don’t get it from Ikenga.</span>
				</Key>
			))}
			{(everyone.length > 0 || account.length > 0) && (
				<p className="m-0">
					Keys like this are set and removed on the server itself, not in the app.
				</p>
			)}
			{shown.length === 0 && (
				<p className="m-0">
					{unreadable(facts, person)
						? `The server couldn’t read which keys are set for ${whom}. Its own log says why.`
						: agent && everyone.length > 0
							? 'The key that is set for everyone works inside the app only, so no agent gets it.'
							: agent && person.me && service.own.length > 0
								? 'You have a key of your own, and Ikenga doesn’t give those to agents on a server.'
								: `No key of this service is set for ${whom} on the server.`}
				</p>
			)}
		</>
	);
}
