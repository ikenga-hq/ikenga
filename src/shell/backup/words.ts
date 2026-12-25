// How a backup is named and measured, on its page and in the restore window.

export function formatBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
	return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

export function backupDate(iso: string): string | null {
	const at = new Date(iso);
	if (!iso || Number.isNaN(at.getTime())) return null;
	return at.toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'short' });
}

/** Made by itself before a restore replaced anything (`backups::SAFETY_COPY`). */
export function isSafetyCopy(path: string): boolean {
	return /[\\/]before-restore-[^\\/]*$/.test(path);
}
