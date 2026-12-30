// What Settings › Access shows: the saved keys grouped by service, and what
// each agent and package can do with them. Built from names only; the answers
// themselves come from the app (`access_overview`), never from a guess here.

import type {
	AccessOverview,
	KeyAsk,
	KeyLastUse,
	KeyWay,
	PackageAccess,
	SavedKey,
	ServerAccess,
} from '@/lib/access/client';
import { keyNames, SERVICES } from './services-model';

/** GitHub and the AI accounts come first; then the order of Services. */
const FIRST = ['github', 'anthropic', 'openai', 'openrouter', 'aimlapi'];

/** Names a service's keys go by that Services doesn't save them under. */
const MORE_NAMES: Readonly<Record<string, readonly string[]>> = {
	supabase: ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY'],
};

/** Keys of no service this list knows. */
export const OTHER = 'other';

export const isServer = (facts: AccessOverview | ServerAccess): facts is ServerAccess =>
	'server' in facts;

interface Known {
	id: string;
	name: string;
	names: readonly string[];
}

const rank = (id: string) => {
	const i = FIRST.indexOf(id);
	return i < 0 ? FIRST.length : i;
};
export const KNOWN: readonly Known[] = SERVICES.map((s) => ({
	id: s.id,
	name: s.name,
	names: [...s.fields.flatMap(keyNames), ...(MORE_NAMES[s.id] ?? [])],
})).sort((a, b) => rank(a.id) - rank(b.id));

export const serviceOf = (key: string): string =>
	KNOWN.find((s) => s.names.includes(key))?.id ?? OTHER;

/** `*` stands for any letters and `?` for one, as packages write them. */
export function matchesPattern(pattern: string, key: string): boolean {
	const source = pattern
		.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		.replace(/\*+/g, '.*')
		.replace(/\?/g, '.');
	return new RegExp(`^${source}$`, 's').test(key);
}

/** What someone can do with a service's keys. */
export type Can = 'can' | 'missing' | 'held' | 'unsure' | 'none';

export const CAN_WORDS: Readonly<Record<Can, string>> = {
	can: 'Can use',
	missing: 'Key missing',
	held: 'Held back',
	unsure: 'Can’t tell',
	none: 'No',
};

export const agentWords = (projects: number): string =>
	projects > 1 ? `Agent, in ${projects} projects` : 'Agent';

export interface AccessService {
	id: string;
	name: string;
	keys: SavedKey[];
	/** Supabase's address and public key are kept with the settings. */
	inSettings: boolean;
	lastUsed: number | null;
}

export type AccessRow =
	| { kind: 'you'; id: 'you'; name: string }
	| { kind: 'agent'; id: string; name: string; projects: number }
	| { kind: 'package'; id: string; name: string; pkg: PackageAccess };

export interface AccessView {
	/** Services with a saved key, or that a package asks for. */
	services: AccessService[];
	/** Names of the services that nothing here has a key for or asks for. */
	unused: string[];
	rows: AccessRow[];
	/** Packages that ask for no key. */
	without: string[];
}

export const sameKey = (a: SavedKey, b: { name: string; scope: string; scopeId: string | null }) =>
	a.name === b.name && a.scope === b.scope && a.scopeId === b.scopeId;

/** When a key was last given out, to `pkg` only when one is named. */
export function lastUse(last: readonly KeyLastUse[], key: SavedKey, pkg?: string): number | null {
	let at: number | null = null;
	for (const u of last) {
		if (!sameKey(key, { name: u.key, scope: u.scope, scopeId: u.scopeId })) continue;
		if (pkg !== undefined && u.package !== pkg) continue;
		if (at === null || u.atMs > at) at = u.atMs;
	}
	return at;
}

/** The key names or patterns a package lists that could be `service`'s. */
export function mentionsOf(
	pkg: PackageAccess,
	service: { id: string; keys: ReadonlyArray<{ name: string }> }
): string[] {
	const known = KNOWN.find((s) => s.id === service.id)?.names ?? [];
	const names = [...known, ...service.keys.map((k) => k.name)];
	return pkg.mentions.filter(
		(m) =>
			names.some((n) => matchesPattern(m, n)) ||
			(service.id === OTHER && !/[*?]/.test(m) && serviceOf(m) === OTHER)
	);
}

export const asksOf = (pkg: PackageAccess, service: { id: string }): KeyAsk[] =>
	pkg.asks.filter((a) => serviceOf(a.key) === service.id);

export function can(row: AccessRow, service: AccessService): Can {
	if (row.kind === 'you') return service.keys.length > 0 || service.inSettings ? 'can' : 'none';
	if (row.kind === 'agent') return service.keys.length > 0 ? 'can' : 'none';
	return packageCan(row.pkg, service);
}

export function packageCan(
	pkg: PackageAccess,
	service: { id: string; keys: ReadonlyArray<{ name: string }> }
): Can {
	const asks = asksOf(pkg, service);
	if (asks.some((a) => a.state === 'can')) return 'can';
	if (asks.some((a) => a.state === 'missing')) return 'missing';
	if (asks.length > 0) return 'held';
	return mentionsOf(pkg, service).length > 0 ? 'unsure' : 'none';
}

export function accessView(
	facts: AccessOverview,
	last: readonly KeyLastUse[],
	supabaseInSettings: boolean
): AccessView {
	const all: AccessService[] = [...KNOWN, { id: OTHER, name: 'Other keys' }].map(({ id, name }) => {
		const keys = facts.keys.filter((k) => serviceOf(k.name) === id);
		const used = keys.map((k) => lastUse(last, k)).filter((at) => at !== null);
		return {
			id,
			name,
			keys,
			inSettings: id === 'supabase' && supabaseInSettings,
			lastUsed: used.length > 0 ? Math.max(...used) : null,
		};
	});
	const wanted = (s: AccessService) =>
		s.keys.length > 0 ||
		s.inSettings ||
		facts.packages.some(
			(p) =>
				asksOf(p, s).length > 0 ||
				// A pattern alone could mean anything, so it brings no service in.
				mentionsOf(p, s).some((m) => !/[*?]/.test(m))
		);
	const services = all.filter(wanted);
	const asking = facts.packages.filter((p) => p.asks.length > 0 || p.mentions.length > 0);
	return {
		services,
		unused: all.filter((s) => !wanted(s) && s.id !== OTHER).map((s) => s.name),
		rows: [
			{ kind: 'you', id: 'you', name: 'You' },
			...facts.agents.map(
				(a): AccessRow => ({
					kind: 'agent',
					id: `agent:${a.name}`,
					name: `@${a.name}`,
					projects: a.projects,
				})
			),
			...asking.map(
				(pkg): AccessRow => ({ kind: 'package', id: `package:${pkg.id}`, name: pkg.name, pkg })
			),
		],
		without: facts.packages.filter((p) => !asking.includes(p)).map((p) => p.name),
	};
}

export const WAY_WORDS: Readonly<Record<KeyWay, string>> = {
	call: 'Ikenga adds it to the package’s web requests. The request leaves from Ikenga, not from the package.',
	page: 'The package’s page gets it when it opens.',
	start: 'The package’s program gets it when it starts.',
	conversation: 'Ikenga uses it for conversations on this engine.',
};

/** Why an ask isn't met. */
export function whyNot(ask: KeyAsk): string | null {
	switch (ask.state) {
		case 'can':
			return null;
		case 'missing':
			return 'No key is saved where Ikenga looks for it.';
		case 'untrusted':
			return 'Ikenga doesn’t give it this key, because the package isn’t built in or signed.';
		case 'undeclared':
			return 'Ikenga doesn’t give it this key, because the package’s own permissions leave it out.';
		case 'notHere':
			return 'On a server, Ikenga gives keys only to a package’s own program, and this package has none.';
	}
}

/** Names of projects and packages, from their ids. */
export interface Names {
	project: (id: string) => string | null;
	pkg: (id: string) => string | null;
}

/** Where a key is kept. */
export function placeWords(key: Pick<SavedKey, 'scope' | 'scopeId'>, nameOf: Names): string {
	const id = key.scopeId ?? '';
	switch (key.scope) {
		case 'project':
			return `Only for the project ${nameOf.project(id) ?? id}`;
		case 'package':
			return `Only for ${nameOf.pkg(id) ?? id}`;
		case 'account':
			return 'Set for you on the server';
		default:
			return 'For every project';
	}
}
