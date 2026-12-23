// Move a file to a window of its own: into Window 2 when that is open.

import { useShellStore } from '@/lib/shell/shell-store';
import { popOutSurface } from '@/lib/window/window-two';
import { showSeatNotice } from '@/shell/companion/seat-notice';

/** What the window's `surface_set` holds: `ViewerSurface` reads the path back,
 *  from the first colon on. */
export const fileSurfaceId = (path: string): string => `viewer:${path}`;

/** The pane shows its placeholder at once, and the file again if this fails. */
export async function popOutFile(path: string): Promise<void> {
	const name = path.split('/').filter(Boolean).pop() ?? path;
	try {
		await popOutSurface(fileSurfaceId(path), {
			projectId: useShellStore.getState().activeProject.id,
			kind: 'viewer',
		});
		showSeatNotice(`${name} moved to Window 2`);
	} catch (err) {
		console.warn('pop-out viewer:', err);
		showSeatNotice(
			`Couldn’t move ${name} to a new window: ${err instanceof Error ? err.message : String(err)}`,
			{ variant: 'error' }
		);
	}
}
