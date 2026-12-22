// Screenshot directory — where the `screenshot_window` / `screenshot_pane`
// commands and the iyke CLI bridge save PNGs. Backed by the Rust
// `screenshot::config` state; persisted to disk by Tauri.

import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
	isRemoteWebSession,
	type ScreenshotConfig as ScreenshotCfg,
	screenshotGetConfig,
	screenshotSetDir,
} from '@/lib/tauri-cmd';
import { open as openDialog } from '@/lib/transport/dialog-shim';
import { SettingsRow } from '@/shell/settings/section';

export const DESKTOP_ONLY_SCREENSHOTS =
	'Only in the desktop app. It takes the screenshots and saves them on that computer; set the folder in Settings there.';

export function ScreenshotDirSectionBody() {
	// Browser session (gap audit rank 15): `screenshot_get_config` /
	// `screenshot_set_dir` are not served, so the section used to sit on
	// "Loading…" forever. Show what is true instead.
	const remote = isRemoteWebSession();
	const [cfg, setCfg] = useState<ScreenshotCfg | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		if (remote) return;
		let cancelled = false;
		screenshotGetConfig()
			.then((c) => {
				if (!cancelled) setCfg(c);
			})
			.catch((e) => {
				if (!cancelled) setError(String(e));
			});
		return () => {
			cancelled = true;
		};
	}, [remote]);

	async function handleChange() {
		setBusy(true);
		setError(null);
		try {
			const picked = await openDialog({ directory: true, multiple: false });
			if (typeof picked === 'string') {
				await screenshotSetDir(picked);
				setCfg(await screenshotGetConfig());
			}
		} catch (e) {
			setError(String(e));
		} finally {
			setBusy(false);
		}
	}

	async function handleReset() {
		setBusy(true);
		setError(null);
		try {
			await screenshotSetDir(null);
			setCfg(await screenshotGetConfig());
		} catch (e) {
			setError(String(e));
		} finally {
			setBusy(false);
		}
	}

	return (
		<>
			<SettingsRow
				label="Screenshots go to"
				desc={
					remote ? (
						<span data-testid="screenshots-desktop-only">{DESKTOP_ONLY_SCREENSHOTS}</span>
					) : (
						<>
							<span className="font-mono">
								{cfg?.effectiveDir ?? (error ? 'Couldn’t read it' : 'Reading…')}
							</span>
							{cfg?.overrideDir && <span className="block">Usually {cfg.defaultDir}</span>}
						</>
					)
				}
			>
				{!remote && (
					<div className="flex gap-2">
						{cfg?.overrideDir && (
							<Button variant="ghost" size="sm" onClick={handleReset} disabled={busy}>
								Use the usual folder
							</Button>
						)}
						<Button variant="outline" size="sm" onClick={handleChange} disabled={busy}>
							Change…
						</Button>
					</div>
				)}
			</SettingsRow>
			{error && (
				<p role="alert" className="m-0 px-4 py-2 text-xs text-[var(--danger-text)]">
					{error}
				</p>
			)}
		</>
	);
}
