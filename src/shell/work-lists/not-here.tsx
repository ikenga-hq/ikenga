// To-dos and scratchpads are kept by the desktop app. A browser says where they
// are and offers nothing that would fail.

import { Notice } from './list';

export const inDesktopApp = (what: string) => `${what} are in the desktop app.`;

export function NotHere({ what }: { what: string }) {
	return (
		<Notice tone="plain" title={`${what} are in the desktop app`}>
			Open Ikenga on the computer it is installed on to see them.
		</Notice>
	);
}
