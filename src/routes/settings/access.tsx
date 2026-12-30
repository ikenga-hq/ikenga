import { createFileRoute } from '@tanstack/react-router';

import { AccessPage } from './-components/access-page';

// What the agents and packages on this computer can use, and when keys were
// used. It only shows; Services, Secrets and Engines change things.
export const Route = createFileRoute('/settings/access')({
	component: AccessPage,
});
