// The Installed list: one row per thing, problems first.
//
// Two copies of a skill are one row that says there are two. An item with
// several problems is one row too, under its worst one. Nothing here reads a
// source; `useEquipment` does, and the sidebar counts and the list are the
// same rows, so they can't disagree.

import type { NgwaItem } from '@ikenga/contract';
import type { PkgHealthIssue, PkgPermissionViolation } from '@/lib/tauri-cmd';
import {
	buildRows,
	conflictOf,
	type MatrixRow,
	type ScopeConflict,
	scopeKeyOf,
} from '@/shell/ngwa/ngwa-scope-model';
import { copiesKey } from './kept-copies';
import { type GroupId, groupOf, type InstalledView } from './location';
import { attemptWords, siteOf } from './permission-words';

export type ProblemKind =
	'broken' | 'stopped' | 'approval' | 'blocked' | 'link' | 'copies' | 'update';

export interface Problem {
	kind: ProblemKind;
	/** The word on the row: "Two copies". */
	short: string;
	/** The sentence under the name. */
	text: string;
	tone: 'danger' | 'waiting' | 'info';
}

/** Worst first. */
const ORDER: readonly ProblemKind[] = [
	'broken',
	'stopped',
	'approval',
	'blocked',
	'link',
	'copies',
	'update',
];

export interface EquipRow {
	key: string;
	label: string;
	kind: string;
	group: GroupId;
	/** The copy that is in use here; null for a package that didn't load. */
	item: NgwaItem | null;
	/** Every copy, the one in use first. */
	copies: NgwaItem[];
	conflict: ScopeConflict | null;
	/** The same two copies even once someone chose to keep both. */
	pair: ScopeConflict | null;
	/** What the install check says about it, when it says something. */
	issue: PkgHealthIssue | null;
	stopped: PkgPermissionViolation[];
	/** `personal` and/or project ids it is in. */
	scopes: string[];
	worksIn: string;
	detail: string;
	off: boolean;
	problems: Problem[];
}

export interface EquipmentInput {
	items: readonly NgwaItem[];
	issues?: readonly PkgHealthIssue[];
	violations?: readonly PkgPermissionViolation[];
	/** Conflicts someone chose to keep (`copiesKey`). */
	kept?: readonly string[];
	/** Newer version by item id, for what the registry index doesn't cover. */
	updates?: ReadonlyMap<string, string>;
	activeProjectId?: string | null;
	projectName: (id: string) => string;
}

/** Not a problem with a package: leftover rows and folders nobody runs. Those
 *  stay in System check. */
export function isPackageProblem(i: PkgHealthIssue): boolean {
	return !['orphan_row', 'pkgs_dir_duplicate', 'records_unavailable'].includes(i.issue.kind);
}

export function issueWords(i: PkgHealthIssue): { short: string; text: string } {
	switch (i.issue.kind) {
		case 'manifest_missing':
			return { short: 'Files missing', text: 'Its files are missing, so it doesn’t run' };
		case 'manifest_unreadable':
			return { short: 'Can’t be read', text: 'Its files can’t be opened, so it doesn’t run' };
		case 'manifest_unparseable':
			return { short: 'Damaged', text: 'Its description file has a mistake, so it doesn’t run' };
		case 'api_incompatible':
			return {
				short: 'Doesn’t fit',
				text: 'It was made for another version of Ikenga, so it doesn’t run',
			};
		case 'register_failed':
		case 'pkgs_dir_unloadable':
			return { short: 'Didn’t load', text: 'It is on this computer but didn’t load' };
		case 'orphan_row':
			return { short: 'Left over', text: 'A record of something that is no longer installed' };
		case 'pkgs_dir_duplicate':
			return { short: 'Duplicate', text: 'A second folder of the same package; it isn’t used' };
		default:
			return { short: 'Not checked', text: 'Installed packages aren’t checked on this server' };
	}
}

const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

/** "It tried to reach a website it may not: registry.npmjs.org, twice". */
export function stoppedText(vs: readonly PkgPermissionViolation[]): string {
	const newest = [...vs].sort((a, b) => b.occurred_at - a.occurred_at)[0];
	if (!newest) return '';
	const same = vs.filter(
		(v) => v.scope_kind === newest.scope_kind && v.attempted === newest.attempted
	).length;
	const what =
		newest.scope_kind === 'http' || newest.scope_kind === 'net'
			? siteOf(newest.attempted)
			: newest.attempted;
	const more = vs.length - same;
	return `It tried to ${attemptWords(newest.scope_kind)} it may not: ${what}, ${times(same)}${
		more > 0 ? `, and ${more} more` : ''
	}`;
}

function problemsOf(
	row: MatrixRow,
	item: NgwaItem,
	conflict: ScopeConflict | null,
	extra: { issue: PkgHealthIssue | null; stopped: PkgPermissionViolation[]; newer?: string },
	projectName: (id: string) => string
): Problem[] {
	const out: Problem[] = [];
	if (extra.issue) out.push({ kind: 'broken', tone: 'danger', ...issueWords(extra.issue) });
	else if (item.state === 'broken') {
		out.push({
			kind: 'broken',
			tone: 'danger',
			short: 'Doesn’t run',
			text: 'It is installed but doesn’t run',
		});
	}
	const rt = item.runtime?.state;
	if (item.state !== 'disabled' && (rt === 'crashed' || rt === 'blocked' || rt === 'parked')) {
		out.push({
			kind: 'stopped',
			tone: 'danger',
			short: 'Stopped',
			text: item.runtime?.last_err
				? `Its background part stopped: ${item.runtime.last_err}`
				: 'Its background part stopped and didn’t come back',
		});
	}
	if (item.trust.state === 'needs_approval' || item.trust.review_pending) {
		out.push({
			kind: 'approval',
			tone: 'waiting',
			short: 'Needs your approval',
			text: 'It can’t run until you allow what it asks for',
		});
	}
	if (extra.stopped.length > 0) {
		out.push({
			kind: 'blocked',
			tone: 'waiting',
			short: 'Was stopped',
			text: stoppedText(extra.stopped),
		});
	}
	if (row.items.some((it) => it.state === 'orphaned')) {
		out.push({
			kind: 'link',
			tone: 'danger',
			short: 'Broken link',
			text: 'It points at files that are no longer there',
		});
	}
	if (conflict) {
		const where =
			conflict.project?.scope.kind === 'project'
				? projectName(conflict.project.scope.project_id)
				: 'a project';
		out.push({
			kind: 'copies',
			tone: 'waiting',
			short: 'Two copies',
			text: `Your personal copy is hidden by ${where}’s copy`,
		});
	}
	const newer = extra.newer ?? (item.state === 'update' ? item.latest_version : null);
	if (newer) {
		out.push({
			kind: 'update',
			tone: 'info',
			short: 'Update ready',
			text: item.version ? `${item.version} to ${newer}` : `${newer} is ready`,
		});
	}
	return out.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
}

/** Descriptions run to paragraphs; a row has one line. */
function firstLine(s: string | null): string {
	return (s ?? '').split('\n')[0]?.trim() ?? '';
}

export function buildEquipment(input: EquipmentInput): EquipRow[] {
	const { items, issues = [], violations = [], kept = [], activeProjectId } = input;
	const issueById = new Map<string, PkgHealthIssue>();
	for (const i of issues) if (isPackageProblem(i) && !issueById.has(i.id)) issueById.set(i.id, i);
	const stoppedById = new Map<string, PkgPermissionViolation[]>();
	for (const v of violations) stoppedById.set(v.pkg_id, [...(stoppedById.get(v.pkg_id) ?? []), v]);

	const activeKey = activeProjectId ? `project:${activeProjectId}` : null;
	const nameOf = (key: string) =>
		key === 'personal' ? 'Every project' : input.projectName(key.slice('project:'.length));
	const owner = new Map(items.map((i) => [i.id, i.display_name || i.name]));

	const rows = buildRows(items).map((row): EquipRow => {
		const rank = (it: NgwaItem) => {
			const k = scopeKeyOf(it.scope);
			return k === activeKey ? 0 : k === 'personal' ? 1 : 2;
		};
		const copies = [...row.items].sort((a, b) => rank(a) - rank(b));
		const item = copies[0] as NgwaItem;
		const found = conflictOf(row);
		const conflict = found && !kept.includes(copiesKey(found)) ? found : null;
		const issue = row.pkg ? (issueById.get(item.id) ?? null) : null;
		if (issue) issueById.delete(item.id);
		const stopped = row.pkg ? (stoppedById.get(item.id) ?? []) : [];
		const keys = [...row.byScope.keys()];
		const problems = problemsOf(
			row,
			item,
			conflict,
			{ issue, stopped, newer: copies.map((c) => input.updates?.get(c.id)).find(Boolean) },
			input.projectName
		);
		const from =
			item.owner_pkg_id && item.owner_pkg_id !== item.id
				? `Came with ${owner.get(item.owner_pkg_id) ?? item.owner_pkg_id}`
				: '';
		return {
			key: row.key,
			label: row.kind === 'schedule' ? item.display_name || item.name : row.label,
			kind: row.kind,
			group: groupOf(row.kind),
			item,
			copies,
			conflict,
			pair: found,
			issue,
			stopped,
			scopes: keys.map((k) => (k === 'personal' ? 'personal' : k.slice('project:'.length))),
			// The nearest place first; the rest are on the item's page.
			worksIn:
				nameOf(scopeKeyOf(item.scope)) +
				(keys.length > 1 && !conflict ? ` and ${keys.length - 1} more` : ''),
			detail: problems[0]?.text ?? (firstLine(item.description) || from),
			off: item.state === 'disabled',
			problems,
		};
	});

	// On disk but never registered: no item, and still the reader's problem.
	for (const issue of issueById.values()) {
		const words = issueWords(issue);
		rows.push({
			key: `broken:${issue.id}`,
			label: issue.id,
			kind: 'app',
			group: 'apps',
			item: null,
			copies: [],
			conflict: null,
			pair: null,
			issue,
			stopped: stoppedById.get(issue.id) ?? [],
			scopes: ['personal'],
			worksIn: '—',
			detail: words.text,
			off: false,
			problems: [{ kind: 'broken', tone: 'danger', ...words }],
		});
	}
	return rows;
}

export const needsAttention = (r: EquipRow): boolean => r.problems.length > 0;
export const hasUpdate = (r: EquipRow): boolean => r.problems.some((p) => p.kind === 'update');

export interface EquipFilter {
	view?: InstalledView;
	group?: GroupId | null;
	/** `personal` or a project id. */
	scope?: string | null;
	search?: string;
}

export function filterEquipment(rows: readonly EquipRow[], f: EquipFilter): EquipRow[] {
	const q = f.search?.trim().toLowerCase() ?? '';
	return rows.filter((r) => {
		if (f.view === 'attention' && !needsAttention(r)) return false;
		if (f.view === 'updates' && !hasUpdate(r)) return false;
		if (f.view === 'off' && !r.off) return false;
		if (f.group && r.group !== f.group) return false;
		if (f.scope && !r.scopes.includes(f.scope)) return false;
		if (!q) return true;
		const it = r.item;
		return [r.label, it?.name, it?.id, it?.description, it?.origin.publisher, it?.install_path]
			.filter(Boolean)
			.join(' ')
			.toLowerCase()
			.includes(q);
	});
}

/** What an agent reads: each problem once, with the item it is about. */
export function attentionSummary(rows: readonly EquipRow[]) {
	return rows.filter(needsAttention).map((r) => ({
		id: r.item?.id ?? r.issue?.id ?? r.key,
		name: r.label,
		kind: r.kind,
		problems: r.problems.map((p) => ({ kind: p.kind, says: p.text })),
	}));
}
