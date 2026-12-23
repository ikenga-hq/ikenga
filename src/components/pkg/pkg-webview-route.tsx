import { DESKTOP_ONLY_REASON } from '@/lib/desktop-only';
import { isRemoteWebSession } from '@/lib/tauri-cmd';
import { PkgWebviewHost } from './pkg-webview-host';

/** A package's address that shows a web page, `/` or any other. */
export function PkgWebviewRoute({
	entry,
	paneId,
}: {
	entry: { pkg_id: string; source: string; partition?: string | null };
	paneId: string;
}) {
	// A native webview can never mount in a browser (gap audit rank 20): say so
	// instead of asking the daemon for a child webview it cannot create.
	if (isRemoteWebSession()) {
		return (
			<div className="p-6 text-sm" role="status">
				<div className="font-semibold mb-1">{DESKTOP_ONLY_REASON}</div>
				<div className="opacity-70">
					This package opens in a native webview, which the browser can't show. Open it in the
					Ikenga desktop app.
				</div>
			</div>
		);
	}
	return (
		<PkgWebviewHost
			pkgId={entry.pkg_id}
			paneId={paneId}
			source={entry.source}
			partition={entry.partition}
		/>
	);
}
