import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

import { LinksTab } from '@/shell/people/links';

// Links to single files, for people with no account. `?owner=` opens it on one
// person's links, for a server admin.
export const Route = createFileRoute('/settings/links')({
	validateSearch: z.object({ owner: z.string().optional().catch(undefined) }),
	component: LinksPage,
});

function LinksPage() {
	const { owner } = Route.useSearch();
	return <LinksTab key={owner ?? ''} owner={owner} />;
}
