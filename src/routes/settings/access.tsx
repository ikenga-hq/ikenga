import { createFileRoute, useSearch } from '@tanstack/react-router';
import { z } from 'zod';

import { GithubPage } from '@/shell/services/page';

import { AccessPage } from './-components/access-page';

// What the agents and packages on this computer can use, and when keys were
// used. It only shows; Services, Secrets and Engines change things.
// `?service=github` opens GitHub: who can use it, and the requests about it.
export const Route = createFileRoute('/settings/access')({
	validateSearch: z.object({ service: z.enum(['github']).optional().catch(undefined) }),
	component: Access,
});

function Access() {
	const service = useSearch({ strict: false, select: (s) => s.service });
	return service === 'github' ? <GithubPage /> : <AccessPage />;
}
