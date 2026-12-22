// The sections of an item's page: the sidebar lists them, the page shows one.
// Ids are the page's old tab names, so `?tab=` can be linked to.

import type { NgwaItem, NgwaKind } from '@ikenga/contract';
import type { EquipRow } from '@/lib/ngwa/equipment';
import { permissionLines } from '@/lib/ngwa/permission-words';

export type SectionId =
	| 'overview'
	| 'flow'
	| 'body'
	| 'permissions'
	| 'settings'
	| 'files'
	| 'usage'
	| 'versions'
	| 'scope'
	| 'copies';

export interface ItemSection {
	id: SectionId;
	label: string;
	count?: number;
}

export function isPackageKind(kind: NgwaKind): boolean {
	return ['app', 'engine', 'tool', 'sidecar', 'bundle'].includes(kind);
}

/** The Markdown (or TOML) file a skill, agent or command is, or null for a kind
 *  that is not a file of its own: a hook is one key of a settings file. */
export function primitiveFile(item: NgwaItem): string | null {
	if (item.kind !== 'skill' && item.kind !== 'agent' && item.kind !== 'command') return null;
	const present = item.placements.filter((p) => p.present && p.path);
	const path =
		(present.find((p) => p.engine === 'claude') ?? present[0])?.path ?? item.install_path;
	if (!path) return null;
	if (item.kind !== 'skill' || /[\\/]SKILL\.md$/i.test(path)) return path;
	return `${path.replace(/[\\/]+$/, '')}/SKILL.md`;
}

export function itemSections(
	item: NgwaItem,
	row: EquipRow | null,
	workflows: number
): ItemSection[] {
	const flow: ItemSection[] =
		item.kind === 'workflow' || workflows > 0
			? [{ id: 'flow', label: 'Workflow', count: workflows || undefined }]
			: [];
	if (isPackageKind(item.kind)) {
		const access = item.trust.perms ? permissionLines(item.trust.perms).length : undefined;
		return [
			{ id: 'overview', label: 'Overview' },
			{ id: 'permissions', label: 'Access', count: access },
			{ id: 'settings', label: 'Settings' },
			{ id: 'files', label: 'Files' },
			{ id: 'usage', label: 'Use' },
			{ id: 'versions', label: 'Versions' },
			...flow,
		];
	}
	const copies = row?.copies.length ?? 1;
	return [
		{ id: 'overview', label: 'Overview' },
		...flow,
		...(primitiveFile(item) ? [{ id: 'body', label: 'Text' } as const] : []),
		{ id: 'usage', label: 'Use' },
		{ id: 'scope', label: 'Works in' },
		...(copies > 1 ? [{ id: 'copies', label: 'Copies', count: copies } as const] : []),
	];
}

/** `?tab=` as a section this item has; the old "activity" tab is "Use". */
export function sectionFromTab(tab: string | null | undefined, has: ItemSection[]): SectionId {
	const id = tab === 'activity' ? 'usage' : tab;
	return has.find((s) => s.id === id)?.id ?? 'overview';
}
