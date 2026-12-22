// D-05 People frame pieces shared by the People tabs (WP-72; WP-76 adds
// Members and Policies; WP-77 adds Audit).
//
// The People views' tab strip, the scope switch, and the `.block` / `.srow2`
// settings rows (`designs/people.html`). Profile and Devices are personal;
// Members and Policies are per project; Audit is both (G-ACCESS §4, §11.1).

import type { ReactNode } from 'react';

import { SegmentedLinks } from '@/components/ui/segmented';
import { cn } from '@/components/ui/utils';
import { isT1Session } from '@/lib/transport/t1-session';

/** The two views of Settings › People. The other pages here have their own
 *  place in the Settings sidebar. */
export const PEOPLE_TABS = [
	{ to: '/settings/members', label: 'People', exact: true },
	{ to: '/settings/policies', label: 'Roles', exact: true },
] as const;

export type PeopleTab = 'profile' | 'devices' | 'members' | 'policies' | 'audit';
export type PeopleScope = 'personal' | 'project';

/** D-05 `TABS[].scopes`: the scopes a tab is live at (G-ACCESS §11.1). */
export const TAB_SCOPES: Readonly<Record<PeopleTab, readonly PeopleScope[]>> = {
	profile: ['personal'],
	devices: ['personal'],
	members: ['project'],
	policies: ['project'],
	// Audit: personal = rows you acted in or are about; project = the
	// active project's rows (`access_audit_list`'s `projectKey`).
	audit: ['personal', 'project'],
};

/** D-05 `#scopeSw`: the scope a tab opens at (G-ACCESS §11.1). */
export function tabScope(tab: PeopleTab): PeopleScope {
	return TAB_SCOPES[tab][0];
}

/** D-05 `TABS[].why`: why the other scope is disabled on a tab (as drawn).
 *  Audit has both scopes live, so no reason. */
export const TAB_SCOPE_WHY: Readonly<Partial<Record<PeopleTab, string>>> = {
	profile: 'A profile is yours, not the project’s.',
	devices: 'Devices pair to this machine, not to a project.',
	members: 'People are invited to a project, not to a machine.',
	policies: 'Roles are defined per project.',
};

const SCOPES = [
	{ id: 'personal', label: 'Personal' },
	{ id: 'project', label: 'Project' },
] as const;

/** D-05 `#scopeSw` (G-ACCESS §11.1 header controls): a tab that lives at
 *  one scope disables the other button with the tab's reason; on Audit both
 *  are live and `scope` / `onScope` drive them. */
export function PeopleScopeSwitch({
	tab,
	scope: chosen,
	onScope,
}: {
	tab: PeopleTab;
	scope?: PeopleScope;
	onScope?: (scope: PeopleScope) => void;
}) {
	const live = TAB_SCOPES[tab];
	const scope = chosen && live.includes(chosen) ? chosen : tabScope(tab);
	return (
		<fieldset
			id="scopeSw"
			aria-label="Scope"
			data-scope={scope}
			className="m-0 inline-flex min-w-0 overflow-hidden rounded-[var(--radius-sm,4px)] border border-[var(--border)] p-0"
		>
			{SCOPES.map((s) => {
				const on = s.id === scope;
				const enabled = live.includes(s.id) && (on || onScope !== undefined);
				return (
					<button
						key={s.id}
						type="button"
						data-scope={s.id}
						aria-pressed={on}
						disabled={!enabled}
						title={enabled ? undefined : TAB_SCOPE_WHY[tab]}
						onClick={enabled && !on ? () => onScope?.(s.id) : undefined}
						className={cn(
							// D-05 `:focus-visible` inside a clipped group: the fieldset's
							// `overflow-hidden` (it rounds the segment fills) cuts any ring
							// drawn outside a button, so the ring is inset — its outer edge
							// on the button's edge — and the end buttons take the group's
							// inner radius so the ring's corners are not clipped either.
							'min-h-[26px] border-r border-[var(--border)] px-3 text-[length:var(--text-micro)] last:border-r-0 focus-visible:-outline-offset-2 first:rounded-l-[calc(var(--radius-sm,4px)-1px)] last:rounded-r-[calc(var(--radius-sm,4px)-1px)]',
							on
								? 'bg-[var(--primary-soft)] text-[var(--fg)]'
								: enabled
									? 'text-[var(--fg-muted)] hover:bg-[var(--bg-raised)] hover:text-[var(--fg)]'
									: 'cursor-not-allowed text-[var(--fg-muted)] opacity-45'
						)}
					>
						{s.label}
					</button>
				);
			})}
		</fieldset>
	);
}

/** D-4 (G-ACCESS §11.2): where access data lives. T1 → the server operator
 *  database; T0 → the daemon's `<data-dir>/access.db` (the desktop proxies
 *  `access_*` to the daemon, P-20, so the window can't name that dir). */
export const T1_ACCESS_STORE = 'server operator database';
export const T0_ACCESS_STORE = '<data-dir>/access.db';

export function accessStorePath(t1: boolean): string {
	return t1 ? T1_ACCESS_STORE : T0_ACCESS_STORE;
}

/** D-05 `.filebar` with D-4 applied: `access store · <path>`. No "Open
 *  file" button (there is no file a principal may open) and no iyke line
 *  (D-10, §15 N-5). */
export function PeopleFileBar({ t1 = isT1Session() }: { t1?: boolean }) {
	return (
		<div
			data-filebar="access-store"
			className="flex items-center gap-2 border-t border-[var(--border-soft)] pt-2 font-mono text-[length:var(--text-micro)]"
		>
			<span className="text-[var(--fg-faint,var(--fg-muted))]">writes</span>
			<span className="truncate text-[var(--fg-muted)]">access store · {accessStorePath(t1)}</span>
		</div>
	);
}

/** What sits under a page's name: the People views, and the scope a page's
 *  rows are for. The name itself comes from the Settings page header. */
export function PeopleHeader({
	tab,
	scope,
	onScope,
}: {
	tab: PeopleTab;
	scope?: PeopleScope;
	onScope?: (scope: PeopleScope) => void;
}) {
	const views = tab === 'members' || tab === 'policies';
	const both = TAB_SCOPES[tab].length > 1;
	if (!views && !both) return null;
	return (
		<div className="flex flex-wrap items-center gap-2">
			{views && <SegmentedLinks items={[...PEOPLE_TABS]} ariaLabel="People views" />}
			{both && (
				<span className="ml-auto">
					<PeopleScopeSwitch tab={tab} scope={scope} onScope={onScope} />
				</span>
			)}
		</div>
	);
}

/** D-05 `.block`: a bordered card with an uppercase micro heading. */
export function PeopleBlock({
	title,
	right,
	children,
	className,
	anchor,
}: {
	title: ReactNode;
	right?: ReactNode;
	children: ReactNode;
	className?: string;
	/** Where a settings search result lands. */
	anchor?: string;
}) {
	return (
		<section
			data-setting={anchor}
			className={cn(
				'overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--bg-surface)]',
				className
			)}
		>
			<h3 className="m-0 flex min-h-9 items-center gap-2 border-b border-[var(--border-soft)] px-4 py-1 text-[13px] font-semibold text-[var(--fg)]">
				{title}
				{right && (
					<span className="ml-auto flex items-center gap-2 font-normal text-xs">{right}</span>
				)}
			</h3>
			<div className="px-4">{children}</div>
		</section>
	);
}

/** D-05 `.srow2`: label (+ sub) on the left, control on the right. */
export function PeopleRow({
	label,
	sub,
	children,
	top,
	htmlFor,
}: {
	label: ReactNode;
	sub?: ReactNode;
	children: ReactNode;
	/** Align to the top (multi-line controls). */
	top?: boolean;
	/** Makes the label a <label> for this control id. */
	htmlFor?: string;
}) {
	return (
		<div
			className={cn(
				'flex min-h-8 flex-wrap gap-3 border-b border-[var(--border-soft)] py-2 last:border-b-0',
				top ? 'items-start' : 'items-center'
			)}
		>
			<span className="w-[176px] flex-none text-[length:var(--text-caption,12px)] text-[var(--fg)]">
				{htmlFor ? <label htmlFor={htmlFor}>{label}</label> : label}
				{sub && (
					<span className="mt-px block text-[length:var(--text-micro)] leading-snug text-[var(--fg-muted)]">
						{sub}
					</span>
				)}
			</span>
			<span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">{children}</span>
		</div>
	);
}

/** D-05 `.cellmenu`: the pill a table cell's menu opens from (a device's
 *  capabilities, a member's role). Merged over the outline `xs` button. */
export const CELL_MENU =
	'h-[22px] gap-1 rounded-full bg-[var(--bg-base)] px-2 text-[length:var(--text-micro)] font-normal text-[var(--fg-muted)] hover:text-[var(--fg)] aria-expanded:border-[var(--primary)] aria-expanded:text-[var(--fg)]';

/** D-05 `.kv`: a quiet mono value. */
export function Kv({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<span
			className={cn('font-mono text-[length:var(--text-micro)] text-[var(--fg-muted)]', className)}
		>
			{children}
		</span>
	);
}
