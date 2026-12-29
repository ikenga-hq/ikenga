import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

import { AuditTab } from '@/shell/people/audit';

// The append-only log: filters by who, device and kind, search, export, and
// the banner for a damaged one (G-ACCESS §6, WP-77). `?kind=` opens it
// already filtered, as "See all in the audit log" on Permissions does.
export const Route = createFileRoute('/settings/audit')({
	validateSearch: z.object({
		kind: z
			.enum(['permission', 'dispatch', 'access', 'pairing', 'people', 'keys'])
			.optional()
			.catch(undefined),
	}),
	component: AuditPage,
});

function AuditPage() {
	const { kind } = Route.useSearch();
	return <AuditTab key={kind ?? 'all'} kind={kind ?? 'all'} />;
}
