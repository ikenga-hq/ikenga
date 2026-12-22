// Asks what "Always for this project" would save for a request that came in.
// What comes back lands on its card; until then the card offers no Always.

import { claudePermissionAlwaysOffer } from '@/lib/tauri-cmd';
import { useCompanionStore } from './companion-store';

export async function findAlways(id: string): Promise<void> {
	const card = useCompanionStore.getState().permissions.find((p) => p.id === id);
	if (!card || card.status !== 'pending' || card.always) return;
	try {
		const found = await claudePermissionAlwaysOffer({
			toolName: card.toolName,
			toolInput: card.toolInput ?? null,
			cwd: card.cwd ?? null,
		});
		if (!found) return;
		useCompanionStore.getState().setAlways(id, found);
	} catch (e) {
		const why = `Couldn’t work out a rule for it: ${e instanceof Error ? e.message : String(e)}`;
		useCompanionStore.getState().setAlways(id, { offer: null, why });
	}
}
