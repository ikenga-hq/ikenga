// Where Ngwa is, read from and written to its address.
//
// The sidebar and the page are two components in two routers: the page lives
// in a pane, the sidebar beside all of them. The address is what they share,
// so a filter survives a reload, a link can carry one, and Back works. Every
// address the five old tabs used still means what it meant (`kind=skill`,
// `filter=updates`, `/ngwa/scopes`, `/ngwa/health?section=…`).

import type { NgwaKind } from '@ikenga/contract';

export type GroupId = 'apps' | 'skills' | 'agents' | 'tools' | 'engines';

export const GROUPS: ReadonlyArray<{ id: GroupId; label: string; kinds: readonly string[] }> = [
	{ id: 'apps', label: 'Apps', kinds: ['app'] },
	{ id: 'skills', label: 'Skills', kinds: ['skill', 'bundle'] },
	{ id: 'agents', label: 'Agents and commands', kinds: ['agent', 'command', 'workflow'] },
	{ id: 'tools', label: 'Tools and hooks', kinds: ['tool', 'hook', 'mcp'] },
	{ id: 'engines', label: 'Engines and services', kinds: ['engine', 'sidecar', 'schedule'] },
];

/** What one thing of each kind is called on screen. */
const KIND_WORD: Record<string, string> = {
	app: 'App',
	engine: 'Engine',
	tool: 'Tool',
	mcp: 'Tool',
	sidecar: 'Service',
	skill: 'Skill',
	agent: 'Agent',
	command: 'Command',
	hook: 'Hook',
	bundle: 'Skill set',
	schedule: 'Scheduled job',
	workflow: 'Workflow',
};
export const kindWord = (kind: NgwaKind | string): string => KIND_WORD[kind] ?? kind;

export function groupOf(kind: NgwaKind | string): GroupId {
	return GROUPS.find((g) => g.kinds.includes(kind))?.id ?? 'engines';
}

/** `kind=` in an address: a group (`apps`), or an older single kind (`skill`,
 *  `mcps`). Unknown or `*` is no filter. */
export function groupFromParam(kind: string | null | undefined): GroupId | null {
	if (!kind) return null;
	const k = kind.toLowerCase();
	const singular = k.replace(/s$/, '');
	return GROUPS.find((g) => g.id === k || g.kinds.includes(singular))?.id ?? null;
}

export type NgwaPlace = 'installed' | 'store' | 'scopes' | 'health' | 'create' | 'item';
export type InstalledView = 'all' | 'attention' | 'updates' | 'off';
export type StoreFrom = 'registry' | 'git' | 'npx';
export type StoreTrust = 'signed' | 'unsigned';

export interface NgwaLocation {
	place: NgwaPlace;
	/** Set on an item's page. */
	itemId: string | null;
	/** The item page's section. */
	tab: string | null;
	view: InstalledView;
	group: GroupId | null;
	/** `personal`, or a project id. */
	scope: string | null;
	from: StoreFrom | null;
	trust: StoreTrust | null;
	search: string;
}

/** `filter=` from the old packages page. */
const OLD_FILTER: Record<string, InstalledView> = {
	updates: 'updates',
	review: 'attention',
	disabled: 'off',
};
const VIEWS: readonly string[] = ['attention', 'updates', 'off'];

export function viewFromParams(view?: string | null, filter?: string | null): InstalledView {
	if (view && VIEWS.includes(view)) return view as InstalledView;
	return (filter && OLD_FILTER[filter]) || 'all';
}

/** The router writes a value that would read as JSON in quotes. */
function plain(v: string | null): string | null {
	if (v === null || !/^".*"$/.test(v)) return v;
	try {
		return String(JSON.parse(v));
	} catch {
		return v;
	}
}

/** The place an address names, or null when it isn't Ngwa's. */
export function readNgwaLocation(path: string | null | undefined): NgwaLocation | null {
	if (!path) return null;
	const [pathname = '', query = ''] = (path.split('#')[0] ?? '').split('?');
	const m = /^\/ngwa(?:\/([a-z]+))?(?:\/([^/]+))?\/?$/.exec(pathname);
	if (!m) return null;
	const place = (m[1] ?? 'installed') as NgwaPlace;
	if (!['installed', 'store', 'scopes', 'health', 'create', 'item'].includes(place)) return null;
	const q = new URLSearchParams(query);
	const get = (k: string) => plain(q.get(k)) || null;
	const from = get('from');
	const trust = get('trust');
	return {
		place,
		itemId: place === 'item' && m[2] ? decodeURIComponent(m[2]) : null,
		tab: get('tab'),
		view: viewFromParams(get('view'), get('filter')),
		group: groupFromParam(get('kind')),
		scope: get('scope'),
		from: from === 'registry' || from === 'git' || from === 'npx' ? from : null,
		trust: trust === 'signed' || trust === 'unsigned' ? trust : null,
		search: get('search') ?? '',
	};
}

/** An Ngwa address. Empty values are left out. */
export function ngwaPath(
	place: Exclude<NgwaPlace, 'item'>,
	params: Record<string, string | null | undefined> = {}
): string {
	const q = new URLSearchParams();
	for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
	const s = q.toString();
	return `/ngwa/${place}${s ? `?${s}` : ''}`;
}

export function itemPath(id: string, tab?: string | null): string {
	return `/ngwa/item/${encodeURIComponent(id)}${tab && tab !== 'overview' ? `?tab=${tab}` : ''}`;
}
