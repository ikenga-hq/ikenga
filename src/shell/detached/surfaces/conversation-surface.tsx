// A conversation popped out into its own window. Files open over it: there is
// no pane beside it here.

import { lazy, Suspense } from 'react';

import { focusMarkerProps } from '@/lib/keymap/context-keys';
import { closeWindow, windowRemoveSurface } from '@/lib/tauri-cmd';

import type { DetachedSurfaceProps } from '../registry';
import { surfaceSuffix } from '../tab-label';

const Conversation = lazy(() =>
	import('@/conversation/conversation').then((m) => ({ default: m.Conversation }))
);

export default function ConversationSurface({ ctx }: DetachedSurfaceProps) {
	const surfaceId = ctx.surfaces[0] ?? '';
	const leave = () =>
		void windowRemoveSurface(ctx.label, surfaceId).catch(() => closeWindow(ctx.label));
	return (
		<div {...focusMarkerProps('conversation')} className="h-full min-h-0">
			<Suspense fallback={null}>
				<Conversation sessionId={surfaceSuffix(surfaceId)} onGone={leave} />
			</Suspense>
		</div>
	);
}
