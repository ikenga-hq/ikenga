import { createFileRoute, redirect } from '@tanstack/react-router';

// An old address. It opens the page that has its settings now.
export const Route = createFileRoute('/settings/workspace')({
	beforeLoad: () => {
		throw redirect({ to: '/settings/layout' });
	},
});
