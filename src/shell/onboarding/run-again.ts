// "Run first-time setup again", from Settings › Updates and about: the one path
// that opens first run for someone who already finished it. Confirms,
// then hands off to the caller's navigation (to `/onboarding`).

import { useShellStore } from '@/lib/shell/shell-store';
import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';

/** Returns whether it was opened (false when the user cancelled). */
export async function runSetupAgain(goToOnboarding: () => void): Promise<boolean> {
	const ok = await confirmDialog(
		'Your settings, projects and packages stay as they are. The first page opens again.',
		{ title: 'Run first-time setup again?', kind: 'info', okLabel: 'Run setup' }
	);
	if (!ok) return false;
	// Opened, not started over: closing the app now must not bring it back.
	useShellStore.getState().enterOnboardingEdit();
	goToOnboarding();
	return true;
}
