// First run: one page at `/onboarding`. Full window, no workspace around it
// (`__root.tsx` sends new installs here and leaves the frame out). The seven
// steps it replaced had addresses of their own; `$.tsx` brings them here.

import { createFileRoute, Outlet, redirect } from '@tanstack/react-router';

import { useShellStore } from '@/lib/shell/shell-store';

export const Route = createFileRoute('/onboarding')({
	beforeLoad: () => {
		const { mode, completedAt } = useShellStore.getState().onboarding;
		// Already set up: an old tab or link must not bring it back. Settings
		// opens it on purpose by asking for `edit` first.
		if (mode === 'first_run' && completedAt !== null) throw redirect({ to: '/' });
	},
	component: Outlet,
});
