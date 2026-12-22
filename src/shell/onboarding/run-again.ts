// "Run again" in Settings: the one path that opens first run for someone who
// already finished it. Confirms, resets the progress, then hands off to the
// caller's navigation (to `/onboarding`).

import { useShellStore } from '@/lib/shell/shell-store';
import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';

/** Returns whether the reset ran (false when the user cancelled). */
export async function runConsecrationAgain(goToOnboarding: () => void): Promise<boolean> {
	const ok = await confirmDialog(
		'Open the first-run page again? Your settings, projects and packages stay as they are.',
		{ title: 'Set up again', kind: 'info' }
	);
	if (!ok) return false;
	useShellStore.getState().resetOnboarding();
	goToOnboarding();
	return true;
}
