import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

import { MembersTab } from '@/shell/people/members';

// Who can work in the open project. `?person=` opens one of them,
// `?leaving=` what is left to do for somebody whose access to the server ended.
export const Route = createFileRoute('/settings/members')({
	validateSearch: z.object({
		person: z.string().optional().catch(undefined),
		leaving: z.string().optional().catch(undefined),
	}),
	component: MembersTab,
});
