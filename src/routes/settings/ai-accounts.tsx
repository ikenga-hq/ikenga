import { createFileRoute } from '@tanstack/react-router';

import { AiAccountsPage } from '@/shell/ai-accounts/page';

// The Claude key everyone here can share, and what your own Claude runs on.
export const Route = createFileRoute('/settings/ai-accounts')({
	component: AiAccountsPage,
});
