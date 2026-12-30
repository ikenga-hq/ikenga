// Settings › Access on a server with accounts: the keys an administrator set
// there and whom they reach, everyone's agents, and the caller's own keys and
// packages. Built from names only (`ServerAccess`).
//
// How a key reaches someone on a server:
// - set for everyone: people, inside the app. No agent and no terminal gets it.
// - set for one account: that person's terminals, agents and packages, from the
//   moment their part of the server starts.
// - a person's own: that person, inside the app.

import type {
	AgentAccess,
	KeyLastUse,
	OrgKey,
	PackageAccess,
	PersonAccess,
	SavedKey,
	ServerAccess,
} from '@/lib/access/client';
import { ago } from '@/shell/people/when';
import {
	agentWords,
	asksOf,
	type Can,
	KNOWN,
	mentionsOf,
	OTHER,
	packageCan,
	serviceOf,
} from './access-model';

export interface ServerService {
	id: string;
	name: string;
	/** All of its keys below, by name, each once. */
	keys: Array<{ name: string }>;
	org: OrgKey[];
	own: SavedKey[];
}

interface Row {
	id: string;
	name: string;
	sub: string;
	under?: boolean;
}
export type ServerRow = Row &
	(
		| { kind: 'person'; person: PersonAccess }
		| { kind: 'agent'; person: PersonAccess; agent: AgentAccess }
		| { kind: 'package'; pkg: PackageAccess }
	);

export interface ServerView {
	services: ServerService[];
	rows: ServerRow[];
	/** Your packages that ask for no key. */
	without: string[];
}

/** A list older than this is of someone who isn't there now. */
const AWAY_MS = 15 * 60_000;

export const personName = (p: Pick<PersonAccess, 'me' | 'name'>) => (p.me ? 'You' : p.name);

/** The keys set for one account. */
export const keysFor = (service: ServerService, person: PersonAccess) =>
	service.org.filter((k) => k.reach === 'account' && k.personId === person.id);
export const keysForEveryone = (service: ServerService) =>
	service.org.filter((k) => k.reach === 'everyone');

export const unreadable = (facts: ServerAccess, person: PersonAccess) =>
	facts.unreadable.some((u) => u.reach === 'account' && u.personId === person.id);

export function serverCan(facts: ServerAccess, row: ServerRow, service: ServerService): Can {
	if (row.kind === 'package') return packageCan(row.pkg, service);
	const { person } = row;
	if (person.disabled) return 'none';
	if (keysFor(service, person).length > 0) return 'can';
	const inApp = keysForEveryone(service).length > 0 || (person.me && service.own.length > 0);
	if (row.kind === 'person' && inApp) return 'can';
	return unreadable(facts, person) ? 'unsure' : 'none';
}

function personSub(p: PersonAccess): string {
	if (p.disabled) return 'Account turned off';
	if (p.agentsSeenAt === null) return 'No agents seen yet';
	const n = p.agents.length;
	return n === 0 ? 'No agents' : `${n} ${n === 1 ? 'agent' : 'agents'}`;
}

const away = (p: PersonAccess, now: number) =>
	p.agentsSeenAt !== null && now - p.agentsSeenAt > AWAY_MS;

export function serverView(facts: ServerAccess, now: number): ServerView {
	const own = facts.ownKeys ?? [];
	const packages = facts.people.find((p) => p.me)?.packages ?? [];
	const all: ServerService[] = [...KNOWN, { id: OTHER, name: 'Other keys' }].map((s) => {
		const org = facts.keys.filter((k) => serviceOf(k.name) === s.id);
		const mine = own.filter((k) => serviceOf(k.name) === s.id);
		const names = new Set([...org, ...mine].map((k) => k.name));
		return { id: s.id, name: s.name, keys: [...names].map((name) => ({ name })), org, own: mine };
	});
	const asking = packages.filter((p) => p.asks.length > 0 || p.mentions.length > 0);
	return {
		services: all.filter(
			(s) =>
				s.keys.length > 0 ||
				packages.some(
					(p) =>
						asksOf(p, s).length > 0 ||
						// A pattern alone could mean anything, so it brings no service in.
						mentionsOf(p, s).some((m) => !/[*?]/.test(m))
				)
		),
		rows: [
			...facts.people.flatMap((person): ServerRow[] => [
				{
					kind: 'person',
					id: `person:${person.id}`,
					name: personName(person),
					sub: personSub(person),
					person,
				},
				...person.agents.map(
					(agent): ServerRow => ({
						kind: 'agent',
						id: `agent:${person.id}:${agent.name}`,
						name: `@${agent.name}`,
						sub:
							agentWords(agent.projects) +
							(away(person, now) && person.agentsSeenAt !== null
								? `, seen ${ago(person.agentsSeenAt, now)}`
								: ''),
						under: true,
						person,
						agent,
					})
				),
			]),
			...asking.map(
				(pkg): ServerRow => ({
					kind: 'package',
					id: `package:${pkg.id}`,
					name: pkg.name,
					sub: 'Your package',
					pkg,
				})
			),
		],
		without: packages.filter((p) => !asking.includes(p)).map((p) => p.name),
	};
}

/** When a key set for `person` was last given to their part of the server. */
export function lastGiven(
	last: readonly KeyLastUse[],
	name: string,
	personId: string | null
): number | null {
	const at = last
		.filter((u) => u.scope === 'account' && u.key === name && (u.personId ?? null) === personId)
		.map((u) => u.atMs);
	return at.length > 0 ? Math.max(...at) : null;
}

/** "Set for everyone", "Set for Maya and Tunde", "Your own": where each key of
 *  a service comes from. */
export function sources(
	service: ServerService,
	people: readonly PersonAccess[]
): Array<{ name: string; from: string[] }> {
	return service.keys.map(({ name }) => {
		const set = service.org.filter((k) => k.name === name);
		const whom = set
			.filter((k) => k.reach === 'account')
			.map((k) => people.find((p) => p.id === k.personId))
			.filter((p) => p !== undefined)
			.sort((a, b) => Number(b.me) - Number(a.me))
			.map((p) => (p.me ? 'you' : p.name));
		return {
			name,
			from: [
				...(set.some((k) => k.reach === 'everyone') ? ['Set for everyone'] : []),
				...(whom.length > 0 ? [`Set for ${new Intl.ListFormat('en').format(whom)}`] : []),
				...(service.own.some((k) => k.name === name) ? ['Your own'] : []),
			],
		};
	});
}

/** People whose part of the server still runs with the keys from before. */
export const waitingForRestart = (facts: ServerAccess) =>
	facts.people.filter((p) => p.restartNeeded === true && !p.disabled);
