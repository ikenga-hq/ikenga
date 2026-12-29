// What Settings › Services says about each service: what uses it, and whether
// it is set up, missing a key, or not used. Read from installed packages and
// the names (never the values) of saved secrets.

import {
	CONNECTOR_REGISTRY,
	type ConnectorDef,
	type ConnectorStatus,
} from '@/lib/onboarding/connectors';
import { manifestTriggersConnector } from '@/lib/onboarding/resolve-connectors';
import type { InstalledManifest } from '@/lib/onboarding/use-installed-manifests';

export interface ServiceField {
	id: string;
	label: string;
	hint?: string;
	placeholder?: string;
	required: boolean;
	/** Typed as dots. */
	hidden: boolean;
	/** The saved secret it becomes, when it becomes one. */
	key?: string;
	/** Other names teams save the same key under. */
	also?: readonly string[];
}

export interface ServiceDef {
	id: string;
	name: string;
	/** What it's for, in a few words. */
	does: string;
	fields: ServiceField[];
	/** The connector that saves it; without one the fields are plain secrets. */
	connector?: ConnectorDef;
}

const DOES: Readonly<Record<string, string>> = {
	supabase: 'Database and sync',
	resend: 'Sends email',
	listmonk: 'Newsletter lists',
	twenty: 'Customer records',
	stripe: 'Payments',
};

const oneKey = (
	id: string,
	name: string,
	does: string,
	label: string,
	key: string,
	also?: readonly string[]
): ServiceDef => ({
	id,
	name,
	does,
	fields: [{ id: 'key', label, required: true, hidden: true, key, also }],
});
const modelKey = (id: string, name: string, key: string) =>
	oneKey(id, name, 'Models, for packages that call them directly', 'API key', key);

export const SERVICES: readonly ServiceDef[] = [
	...CONNECTOR_REGISTRY.map(
		(connector): ServiceDef => ({
			id: connector.id,
			name: connector.display,
			does: DOES[connector.id] ?? connector.tagline,
			connector,
			fields: connector.fields.map((f) => ({
				id: f.id,
				label: f.label,
				hint: f.hint,
				placeholder: f.placeholder,
				required: f.required,
				hidden: f.type === 'password',
				key: f.vaultKey,
			})),
		})
	),
	modelKey('anthropic', 'Anthropic', 'ANTHROPIC_API_KEY'),
	modelKey('openai', 'OpenAI', 'OPENAI_API_KEY'),
	oneKey(
		'openrouter',
		'OpenRouter',
		'Models from many companies, with one key',
		'API key',
		'OPENROUTER_API_KEY'
	),
	modelKey('aimlapi', 'AI/ML API', 'AIML_API_KEY'),
	oneKey('github', 'GitHub', 'Code, issues and pull requests', 'Access token', 'GITHUB_TOKEN', [
		'GH_TOKEN',
		'GITHUB_PAT',
		'GITHUB_ACCESS_TOKEN',
		'GITHUB_API_KEY',
	]),
	oneKey('linear', 'Linear', 'Issues and projects', 'API key', 'LINEAR_API_KEY', [
		'LINEAR_TOKEN',
		'LINEAR_ACCESS_TOKEN',
	]),
];

/** Every name a field's secret goes by, the usual one first. */
export const keyNames = (f: ServiceField): string[] => (f.key ? [f.key, ...(f.also ?? [])] : []);

/** Where a new value goes: over the one that is saved, whatever its name. */
export const saveAs = (f: ServiceField, savedKeys: readonly string[]): string | undefined =>
	keyNames(f).find((k) => savedKeys.includes(k)) ?? f.key;

export type ServiceState = 'set_up' | 'key_missing' | 'not_used' | 'unknown';

export interface ServiceView {
	def: ServiceDef;
	state: ServiceState;
	/** Names of the installed packages that ask for it. */
	usedBy: string[];
	/** Something of it is saved, so it can be removed. */
	saved: boolean;
	/** Names of its secrets that are saved. */
	savedKeys: string[];
	/** Labels of what is still missing, when known. */
	missing: string[];
	/** For `unknown`: why it couldn't be told. */
	why: string | null;
}

export interface ServiceFacts {
	installed: readonly InstalledManifest[];
	/** Names of saved secrets; `null` when they couldn't be read. */
	keys: readonly string[] | null;
	keysWhy: string | null;
	/** Supabase keeps its address outside the secrets. */
	supabase: ConnectorStatus | null;
	supabaseWhy: string | null;
}

function usedBy(def: ServiceDef, installed: readonly InstalledManifest[]): string[] {
	return installed
		.filter((p) => {
			if (def.connector) return manifestTriggersConnector(p.manifest, def.connector);
			const asks = p.manifest.permissions?.['vault.keys'] ?? [];
			return def.fields.some((f) => keyNames(f).some((k) => asks.includes(k)));
		})
		.map((p) => p.display)
		.sort((a, b) => a.localeCompare(b));
}

export function serviceViews(
	facts: ServiceFacts,
	defs: readonly ServiceDef[] = SERVICES
): ServiceView[] {
	return defs.map((def) => {
		const users = usedBy(def, facts.installed);
		const required = def.fields.filter((f) => f.required);
		let complete: boolean;
		let saved: boolean;
		let missing: string[] = [];
		const savedKeys = def.fields.flatMap((f) =>
			keyNames(f).filter((k) => facts.keys?.includes(k))
		);
		let why: string | null = null;

		if (def.id === 'supabase') {
			why = facts.supabase === null ? facts.supabaseWhy : null;
			complete = facts.supabase === 'configured';
			saved = facts.supabase !== null && facts.supabase !== 'not_configured';
			missing = facts.supabase === 'not_configured' ? required.map((f) => f.label) : [];
		} else {
			const keys = facts.keys ? new Set(facts.keys) : null;
			why = keys ? null : facts.keysWhy;
			const absent = required.filter((f) => f.key && !keyNames(f).some((k) => keys?.has(k)));
			complete = keys !== null && absent.length === 0;
			saved = savedKeys.length > 0;
			missing = keys ? absent.map((f) => f.label) : [];
		}

		const known = def.id === 'supabase' ? facts.supabase !== null : facts.keys !== null;
		let state: ServiceState;
		if (!known) state = users.length > 0 ? 'unknown' : 'not_used';
		else if (complete) state = 'set_up';
		else if (users.length > 0 || saved) state = 'key_missing';
		else state = 'not_used';
		return {
			def,
			state,
			usedBy: users,
			saved,
			savedKeys,
			missing,
			why: state === 'unknown' ? why : null,
		};
	});
}

/** "Outbound", "Outbound and Tasks", "Outbound, Tasks and Sales". */
export function listNames(names: readonly string[]): string {
	if (names.length < 2) return names[0] ?? '';
	return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}
