import { createFileRoute, redirect } from '@tanstack/react-router';

// An old address. It opens the page that has its settings now.
export const Route = createFileRoute('/settings/artifact-grid')({
	beforeLoad: () => {
		throw redirect({ to: '/settings/layout', search: { show: 'workspace.artifact.defaultSink' } });
	},
});
