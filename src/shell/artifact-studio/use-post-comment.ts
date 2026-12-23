// Making a comment and sending it: two steps, and the first is never lost to
// the second. Once saved, it is in the list, sent or not.

import { useCallback, useState } from 'react';
import { commentCreate, pinScreenshotWrite } from '@/lib/tauri-cmd';
import { errorText } from '@/lib/work-lists/words';
import { useMayNot } from '@/shell/automations/use-access';
import { useCommentsChanged } from './comments';
import { holdComment } from './held-comments';
import { asksYou, type Place, sendComment } from './send-to';

export interface NewComment {
	selector: string;
	text: string;
	positionX?: number;
	positionY?: number;
	screenshotBase64?: string;
}

/** `said`: it is saved, and this became of sending it. */
export type Posted = { said: string; sent: boolean };

export function usePostComment(path: string) {
	const [busy, setBusy] = useState(false);
	const changed = useCommentsChanged();
	const mayNot = useMayNot();
	const mayNotSend = mayNot('comment_route');

	/** Rejects only when nothing was saved. */
	const post = useCallback(
		async (c: NewComment, to: Place): Promise<Posted> => {
			setBusy(true);
			try {
				// The picture only helps; a comment without it is still a comment.
				const screenshotPath = c.screenshotBase64
					? await pinScreenshotWrite(c.screenshotBase64).catch(() => null)
					: null;
				const made = await commentCreate({
					artifactPath: path,
					selector: c.selector,
					text: c.text,
					positionX: c.positionX,
					positionY: c.positionY,
					screenshotPath,
				});
				changed();
				if (mayNotSend) return { said: 'Saved for the others here.', sent: true };
				if (to.kind === 'session' && asksYou(to)) {
					await holdComment(made, to.id);
					return { said: `Saved. It goes to ${to.name} once you have answered it.`, sent: true };
				}
				try {
					return { said: await sendComment(made.id, to), sent: true };
				} catch (e) {
					return { said: `Saved, but not sent. ${errorText(e)}`, sent: false };
				}
			} finally {
				setBusy(false);
				changed();
			}
		},
		[path, changed, mayNotSend]
	);
	return { post, busy, mayNotSend, mayNotComment: mayNot('comment_create') };
}
