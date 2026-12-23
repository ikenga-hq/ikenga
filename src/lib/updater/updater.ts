// Thin typed wrapper over @tauri-apps/plugin-updater. The plugin's check()
// hits the endpoint declared in tauri.conf.json plugins.updater.endpoints
// (the GitHub Releases latest.json), verifies the bundle sig against the
// embedded minisign pubkey, and exposes download() + install().
//
// This file is the only allowed consumer of the update surface — it routes
// through the transport shim so that browser sessions do not statically depend
// on the Tauri plugin packages.

import { recordShellUpdateAvailable } from '@/lib/notifications/record-update';
import { isWindows } from '@/lib/platform';
import { restart, setInstallOnQuit } from '@/lib/quit/quit';
import { quitGo } from '@/lib/tauri-cmd';
import { checkForUpdate as transportCheckForUpdate, type UpdateInfo } from '@/lib/transport';

export type { UpdateInfo } from '@/lib/transport';

/**
 * Check the configured endpoint for a newer release. Returns null when the
 * current version is up to date, or when the check fails (network down,
 * endpoint 404, sig mismatch — log + degrade gracefully).
 */
export async function checkForUpdate(): Promise<UpdateInfo | null> {
	const info = await transportCheckForUpdate();
	// WP-40 `update` producer. Every check (banner poll, About "Check now")
	// funnels through here; Rust dedupes per version. Not awaited — recording
	// must never slow or fail the check.
	if (info) void recordShellUpdateAvailable(info.version);
	return info;
}

/**
 * Download the update, and put it in place where that ends nothing.
 *
 * On Windows installing ends the app at once: the updater starts the installer
 * and exits. So there it is only downloaded, and `restartApp` installs it.
 * Elsewhere the files are replaced under the running app, and a restart takes
 * them up. Either way nothing leaves the app but `restartApp` and a quit, both
 * of which ask first (`lib/quit/`).
 *
 * On Linux the install goes through an elevated `pkexec`/`dpkg` step whose
 * progress the download can't show, so the bar stands still near the end.
 */
export async function installUpdate(
	info: UpdateInfo,
	onProgress?: (bytesDownloaded: number, totalBytes: number | null) => void
): Promise<void> {
	const update = info.handle;
	if (!update?.download || !update.install) {
		throw new Error('[updater] installUpdate called without a valid desktop update handle');
	}

	let downloaded = 0;
	let total: number | null = null;
	await update.download((event: any) => {
		switch (event.event) {
			case 'Started':
				total = event.data.contentLength ?? null;
				downloaded = 0;
				break;
			case 'Progress':
				downloaded += event.data.chunkLength;
				onProgress?.(downloaded, total);
				break;
			case 'Finished':
				onProgress?.(total ?? downloaded, total);
				break;
		}
	});
	if (isWindows) setInstallOnQuit(() => update.install({ restartAfterInstall: false }));
	else await update.install();
}

/** Take up the update that is ready. Asks first; `false` when the person
 *  stays. `before` runs once they have agreed. */
export function restartApp(info: UpdateInfo, before?: () => void): Promise<boolean> {
	return restart(async () => {
		before?.();
		if (isWindows) await info.handle.install();
		else await quitGo(true);
	});
}
