import { useEffect, useRef } from 'react';

import { cn } from '@/components/ui/utils';
import { isWindows } from '@/lib/platform';
import { isBrowserHost } from '@/lib/transport';
import {
	fieldAnchor,
	SETTINGS_SECTIONS,
	type SettingsFieldMeta,
	type SettingsFieldRoute,
	type SettingsSectionId,
	settingsRoute,
} from '@/shell/settings/nav';

export interface SettingsSearchHit {
	sectionId: SettingsSectionId;
	sectionLabel: string;
	field: string | null;
	label: string;
	help: string;
	keywords: string;
	/** The page the setting is on. */
	route: SettingsFieldRoute;
	/** The control on that page. */
	anchor: string;
	only?: SettingsFieldMeta['only'];
}

const HITS: SettingsSearchHit[] = SETTINGS_SECTIONS.flatMap((section) =>
	section.fields.map((meta) => ({
		sectionId: section.id,
		sectionLabel: section.label,
		field: meta.field,
		label: meta.label,
		help: meta.help ?? '',
		keywords: meta.keywords ?? '',
		route: meta.route ?? settingsRoute(section.id),
		anchor: fieldAnchor(meta),
		only: meta.only,
	}))
);

/** Settings with every typed word. The best match's page comes first: a word
 *  in the setting's name beats one in its other words or its page's name. */
export function searchSettings(query: string): SettingsSearchHit[] {
	const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return [];
	const has = (text: string) => words.every((w) => text.toLowerCase().includes(w));
	const rank = (hit: SettingsSearchHit) =>
		has(hit.label) ? 0 : has(`${hit.label} ${hit.help} ${hit.keywords}`) ? 1 : 2;
	const found = HITS.filter((hit) =>
		has(`${hit.label} ${hit.help} ${hit.keywords} ${hit.sectionLabel}`)
	);
	const best = new Map<SettingsSectionId, number>();
	for (const hit of found) {
		best.set(hit.sectionId, Math.min(best.get(hit.sectionId) ?? 2, rank(hit)));
	}
	const order = [...best.keys()].sort((a, b) => best.get(a)! - best.get(b)!);
	return order.flatMap((id) =>
		found.filter((hit) => hit.sectionId === id).sort((a, b) => rank(a) - rank(b))
	);
}

/** The address that opens the page with the setting marked. */
export function settingsHitPath(hit: Pick<SettingsSearchHit, 'route' | 'anchor'>): string {
	return hit.anchor ? `${hit.route}?show=${encodeURIComponent(hit.anchor)}` : hit.route;
}

/** Why a setting isn't on this computer, or `null` when it is. */
export function notHere(only: SettingsFieldMeta['only']): string | null {
	switch (only) {
		case 'windows':
			return isWindows ? null : 'Only on Windows.';
		case 'browser':
			return isBrowserHost() ? null : 'Only when Ikenga is open in a browser.';
		case 'desktop':
			return isBrowserHost() ? 'Only in the desktop app.' : null;
		case 'server':
			return isBrowserHost() ? null : 'Only on an Ikenga server.';
		default:
			return null;
	}
}

function Marked({ text, query }: { text: string; query: string }) {
	const q = query.trim().toLowerCase();
	const index = text.toLowerCase().indexOf(q);
	if (!q || index < 0) return <>{text}</>;
	return (
		<>
			{text.slice(0, index)}
			<mark className="rounded-sm bg-[var(--achievement-wash)] text-[var(--achievement-text)]">
				{text.slice(index, index + q.length)}
			</mark>
			{text.slice(index + q.length)}
		</>
	);
}

interface SettingsSearchResultsProps {
	query: string;
	hits: readonly SettingsSearchHit[];
	/** Index into `hits`, moved with the arrow keys. */
	active: number;
	listId: string;
	onHover: (index: number) => void;
	onGo: (hit: SettingsSearchHit) => void;
}

export const hitDomId = (listId: string, index: number) => `${listId}-${index}`;

export function SettingsSearchResults({
	query,
	hits,
	active,
	listId,
	onHover,
	onGo,
}: SettingsSearchResultsProps) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		ref.current?.querySelector(`[data-hit="${active}"]`)?.scrollIntoView?.({ block: 'nearest' });
	}, [active]);

	const groups: Array<{ label: string; rows: Array<{ hit: SettingsSearchHit; index: number }> }> =
		[];
	hits.forEach((hit, index) => {
		const last = groups.at(-1);
		if (last?.label === hit.sectionLabel) last.rows.push({ hit, index });
		else groups.push({ label: hit.sectionLabel, rows: [{ hit, index }] });
	});

	return (
		<div ref={ref} className="flex w-full flex-col gap-5 px-6 pt-6 pb-10">
			<div>
				<h1 role="status" className="text-lg font-semibold text-foreground">
					{hits.length === 0
						? `No settings match “${query.trim()}”`
						: `${hits.length} setting${hits.length === 1 ? '' : 's'} for “${query.trim()}”`}
				</h1>
				<p className="m-0 pt-1 text-xs text-muted-foreground">
					{hits.length === 0
						? 'Try another word, such as look or text size.'
						: '↑ and ↓ move, Enter opens the page with that setting marked, Esc goes back.'}
				</p>
			</div>
			<div id={listId} role="listbox" aria-label="Settings found" className="flex flex-col gap-5">
				{groups.map((group) => (
					// biome-ignore lint/a11y/useSemanticElements: a listbox group; a fieldset isn't one
					<div
						key={`${group.label}-${group.rows[0]?.index}`}
						role="group"
						aria-label={group.label}
						className="flex flex-col gap-2"
					>
						<div aria-hidden className="text-sm font-semibold text-foreground">
							{group.label}
						</div>
						<div className="divide-y divide-border-soft overflow-hidden rounded-[var(--radius-lg)] border border-border bg-[var(--bg-surface)]">
							{group.rows.map(({ hit, index }) => {
								const why = notHere(hit.only);
								const q = query.trim().toLowerCase();
								const also =
									q && !`${hit.label} ${hit.help}`.toLowerCase().includes(q) && hit.keywords;
								return (
									<div
										key={`${hit.anchor}:${hit.label}`}
										id={hitDomId(listId, index)}
										role="option"
										tabIndex={-1}
										data-hit={index}
										aria-selected={index === active}
										aria-disabled={why ? true : undefined}
										onMouseMove={() => index !== active && onHover(index)}
										onClick={() => !why && onGo(hit)}
										onKeyDown={(e) => e.key === 'Enter' && !why && onGo(hit)}
										className={cn(
											'px-4 py-2.5 text-[13px]',
											why ? 'cursor-default' : 'cursor-pointer',
											index === active &&
												'bg-[var(--bg-raised)] outline-2 -outline-offset-2 outline-ring outline-solid'
										)}
									>
										<div className={why ? 'text-muted-foreground' : 'text-foreground'}>
											<Marked text={hit.label} query={query} />
										</div>
										{(why || hit.help) && (
											<div className="text-xs text-muted-foreground">
												{why ?? <Marked text={hit.help} query={query} />}
											</div>
										)}
										{!why && also && (
											<div className="text-xs text-muted-foreground">
												Also found as: <Marked text={hit.keywords} query={query} />
											</div>
										)}
									</div>
								);
							})}
						</div>
					</div>
				))}
			</div>
		</div>
	);
}
