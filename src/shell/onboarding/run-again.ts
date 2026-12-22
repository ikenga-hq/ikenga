// "Run first-time setup again", from Settings › Updates and about. Confirms,
// resets the first-run steps, then hands off to the caller's navigation.

import { useShellStore } from '@/lib/shell/shell-store';
import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';

/** Returns whether the reset ran (false when the user cancelled). */
export async function runConsecrationAgain(goToOnboarding: () => void): Promise<boolean> {
	const ok = await confirmDialog(
		'Your settings and projects stay. You go through the first steps again.',
		{ title: 'Run first-time setup again?', kind: 'info', okLabel: 'Run setup' }
	);
	if (!ok) return false;
	useShellStore.getState().resetOnboarding();
	goToOnboarding();
	return true;
}
