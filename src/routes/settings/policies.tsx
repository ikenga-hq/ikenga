import { createFileRoute } from '@tanstack/react-router';

import { PoliciesTab } from '@/shell/people/policies';

// What each role may do in this project, and who answers sensitive requests
// (G-ACCESS §4.1, §5.2).
export const Route = createFileRoute('/settings/policies')({
	component: PoliciesTab,
});
