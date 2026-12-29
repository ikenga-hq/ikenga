// "Remove everything Ikenga saved here", and the shared localStorage-key catalog the
// layout reset on Settings › Layout also reads. Wipes the SQLite
// cache, browser localStorage, AND the durable settings_kv mirror so a user
// who clicks here gets a true clean slate (auth + theme survive).

import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { loadAppDb } from '@/lib/sql-db';
import { settingsClearAll } from '@/lib/tauri-cmd';
import { SettingsRow } from '@/shell/settings/section';

// Persistence keys this UI knows how to clear. Kept in one place so adding a
// new persisted store means adding it here too — the button is otherwise a
// footgun.
export const KNOWN_LOCALSTORAGE_KEYS = [
	'shell-store',
	'ikenga-dock',
	'ikenga-shell',
	'entity-store',
	'terminal.tabs',
	'__boot_timings__',
];

export const LAYOUT_LS_PREFIX = '__lstate__:';

export function ClearDataSectionBody() {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function handleClear() {
		const ok = await confirmDialog(
			'Settings, layout, lists and the list of past sessions go. Your look, secrets, screenshots, projects and anything in Supabase stay. This can’t be undone unless you have a backup. Ikenga reloads.',
			{ title: 'Remove everything Ikenga saved here?', kind: 'warning', okLabel: 'Remove' }
		);
		if (!ok) return;
		setBusy(true);
		setError(null);
		try {
			// SQLite content tables.
			try {
				const db = await loadAppDb();
				const tables = [
					'layout_state',
					'viewer_recents',
					'claude_sessions',
					'past_sessions',
					'session_costs',
					'render_queue',
					'mbox_sync_state',
					'storyboards',
					'storyboard_beats',
					'storyboard_jobs',
				];
				for (const t of tables) {
					try {
						await db.execute(`DELETE FROM ${t}`);
					} catch (e) {
						console.warn(`[settings] DELETE FROM ${t} failed`, e);
					}
				}
			} catch (e) {
				console.warn('[settings] sqlite unavailable for clear', e);
			}

			// settings_kv mirror — wipe it too so the user gets a truly fresh
			// state on reload. Without this, the agent/onboarding state would
			// survive because hydrateSettingsFromRust pulls them back in.
			try {
				await settingsClearAll();
			} catch (e) {
				console.warn('[settings] settings_clear_all failed', e);
			}

			// localStorage: nuke everything except auth/theme so the user isn't
			// booted out and the app reopens looking the same.
			const keep = new Set(['ikenga-shell']);
			const all: string[] = [];
			for (let i = 0; i < localStorage.length; i++) {
				const k = localStorage.key(i);
				if (k) all.push(k);
			}
			for (const k of all) {
				if (!keep.has(k) && !k.startsWith('sb-')) localStorage.removeItem(k);
			}
			for (const k of KNOWN_LOCALSTORAGE_KEYS) {
				if (k !== 'ikenga-shell') localStorage.removeItem(k);
			}

			window.location.reload();
		} catch (e) {
			setError(String(e));
		} finally {
			setBusy(false);
		}
	}

	return (
		<>
			<SettingsRow
				anchor="clear-data"
				label="Remove everything Ikenga saved here"
				desc="Settings, layout, lists and the list of past sessions. Your look, secrets, screenshots, projects and anything in Supabase stay."
			>
				<Button variant="outline" size="sm" onClick={handleClear} disabled={busy}>
					{busy ? 'Removing…' : 'Remove…'}
				</Button>
			</SettingsRow>
			{error && (
				<p role="alert" className="m-0 px-4 py-2 text-xs text-[var(--danger-text)]">
					{error}
				</p>
			)}
		</>
	);
}
