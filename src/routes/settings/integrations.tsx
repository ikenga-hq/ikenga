import { createFileRoute, redirect } from '@tanstack/react-router';

// An old address. It opens the page that has its settings now.
export const Route = createFileRoute('/settings/integrations')({
	beforeLoad: () => {
		throw redirect({ to: '/settings/services' });
	},
});
