import { createFileRoute } from '@tanstack/react-router';

import { SpendingPage } from '@/shell/spending/spending';

// What people and agents spent on AI this month, and the limits on it.
export const Route = createFileRoute('/settings/spending')({
	component: SpendingPage,
});
