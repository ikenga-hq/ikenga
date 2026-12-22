// To-dos and scratchpads live in the app on the computer that runs it. The
// server behind the browser version doesn't serve them yet, and says so.

import { Notice } from './list';

export const HERE_ONLY = 'Only in the desktop app for now';

export function NotHere({ what }: { what: string }) {
	return (
		<Notice tone="plain" title={`${what} can’t be shown here yet`}>
			They’re in the Ikenga app on the computer that made them. This server doesn’t offer them to a
			browser yet.
		</Notice>
	);
}
