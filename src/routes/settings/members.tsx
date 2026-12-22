import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

import { MembersTab } from '@/shell/people/members';

// Who can work in the open project. `?person=` opens one of them.
export const Route = createFileRoute('/settings/members')({
	validateSearch: z.object({ person: z.string().optional().catch(undefined) }),
	component: MembersTab,
});
