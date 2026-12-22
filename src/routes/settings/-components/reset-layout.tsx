import { RotateCcw } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { loadAppDb } from '@/lib/sql-db';
import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';
import { LAYOUT_LS_PREFIX } from './clear-data';

export function ResetLayoutButton() {
	const [busy, setBusy] = useState(false);

	async function handleReset() {
		const ok = await confirmDialog(
			'Every pane, its size and its open tabs go back to how Ikenga started. Your files, sessions and settings stay. The window reloads.',
			{ title: 'Put the layout back?', kind: 'warning', okLabel: 'Put it back' }
		);
		if (!ok) return;
		setBusy(true);
		try {
			try {
				const db = await loadAppDb();
				await db.execute('DELETE FROM layout_state');
			} catch (e) {
				console.warn('[settings] failed to clear layout_state', e);
			}
			const toRemove: string[] = [];
			for (let i = 0; i < localStorage.length; i++) {
				const k = localStorage.key(i);
				if (!k) continue;
				if (k.startsWith(LAYOUT_LS_PREFIX)) toRemove.push(k);
			}
			for (const k of toRemove) localStorage.removeItem(k);
			localStorage.removeItem('ikenga-dock');
			localStorage.removeItem('terminal.tabs');
			window.location.reload();
		} finally {
			setBusy(false);
		}
	}

	return (
		<Button variant="outline" size="sm" onClick={handleReset} disabled={busy}>
			<RotateCcw aria-hidden />
			Put the layout back…
		</Button>
	);
}
