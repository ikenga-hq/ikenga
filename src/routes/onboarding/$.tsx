// Every address first run used to have (`/onboarding/welcome` … `/done`, and
// the step names before those) opens the one page it is now.

import { createFileRoute, redirect } from '@tanstack/react-router';

export const Route = createFileRoute('/onboarding/$')({
	beforeLoad: () => {
		throw redirect({ to: '/onboarding', replace: true });
	},
});
