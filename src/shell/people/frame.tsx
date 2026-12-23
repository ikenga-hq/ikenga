// The three views of the People page.

import { Link } from '@tanstack/react-router';

/** The views of Settings › People. */
export const PEOPLE_TABS = [
	{ to: '/settings/members', label: 'People' },
	{ to: '/settings/links', label: 'Links to files' },
	{ to: '/settings/policies', label: 'Roles' },
] as const;

/** Links, not tabs: each view is a page with an address. */
export function PeopleTabs() {
	return (
		<nav aria-label="People views" className="flex gap-6 border-b border-border">
			{PEOPLE_TABS.map((t) => (
				<Link
					key={t.to}
					to={t.to}
					activeProps={{ 'aria-current': 'page' }}
					className="-mb-px border-b-2 border-transparent pb-2.5 text-[13px] text-muted-foreground hover:text-foreground aria-[current=page]:border-foreground aria-[current=page]:font-medium aria-[current=page]:text-foreground"
				>
					{t.label}
				</Link>
			))}
		</nav>
	);
}
