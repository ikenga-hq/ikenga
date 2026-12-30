import { createFileRoute } from '@tanstack/react-router';

import { AiAccountsPage } from '@/shell/ai-accounts/page';

// The AI keys everyone here can share, and your own sign-ins.
export const Route = createFileRoute('/settings/ai-accounts')({
	component: AiAccountsPage,
});
