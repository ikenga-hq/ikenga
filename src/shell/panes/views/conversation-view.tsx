// A conversation as a pane (docs/chat/spec.md §9.3). Drawing it is
// `src/conversation`; this gives it a place: files beside it, popping out,
// leaving when it was deleted, and the screen a session is started from.

import { MessageSquareOff } from 'lucide-react';
import { useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { FeedbackState } from '@/components/ui/feedback-state';
import { Conversation } from '@/conversation/conversation';
import { NewConversation } from '@/conversation/new-conversation';
import { focusMarkerProps } from '@/lib/keymap/context-keys';
import { usePaneStore } from '@/lib/panes/pane-store';
import { useShellStore } from '@/lib/shell/shell-store';
import { useIsSurfaceDetached } from '@/lib/window/detached-surfaces';
import {
	closeConversation,
	conversationStarted,
	conversationSurfaceId,
	openFileBeside,
	replaceNewSession,
} from '@/shell/conversations/open';
import {
	lastSessionKind,
	NEW_CONVERSATION,
	rememberSessionKind,
	type SessionKind,
	useConversationsEnabled,
} from '@/shell/conversations/store';
import { useConversationSync } from '@/shell/conversations/sync';
import { showConversationTerminal } from '@/shell/conversations/terminal';
import { createClaudeTerminalSession } from '@/terminal/single-terminal';

import { DetachedSurfacePlaceholder } from './detached-placeholder';

export default function ConversationPaneView({
	paneId,
	sessionId,
}: {
	paneId: string;
	sessionId: string;
}) {
	const enabled = useConversationsEnabled();
	const surfaceId = conversationSurfaceId(sessionId);
	const detached = useIsSurfaceDetached(surfaceId);
	useConversationSync(enabled && !detached ? sessionId : null);

	if (!enabled) {
		return (
			<FeedbackState
				variant="empty"
				fill
				icon={MessageSquareOff}
				heading="Conversations are off"
				body="Nothing was deleted. Turn them on again in Settings to read this one."
				action={
					<Button
						size="sm"
						onClick={() =>
							usePaneStore.getState().addTab(paneId, { kind: 'route', path: '/settings/engines?show=workspace.conversations' })
						}
					>
						Open Settings
					</Button>
				}
			/>
		);
	}
	if (sessionId === NEW_CONVERSATION) return <NewSession />;
	if (detached) return <DetachedSurfacePlaceholder surfaceId={surfaceId} noun="conversation" />;
	return (
		<div {...focusMarkerProps('conversation')} className="h-full min-h-0">
			<Conversation
				sessionId={sessionId}
				onOpenFiles={(files, index) => {
					const file = files[index];
					// Attachments open over the conversation: the file routes, and so
					// the viewer pane, can't read them.
					if (file && file.attachmentId === null) openFileBeside(paneId, file.path);
				}}
				onShowTerminal={(terminal, session) => showConversationTerminal(terminal, session, paneId)}
				onGone={() => closeConversation(sessionId)}
			/>
		</div>
	);
}

const KINDS: { id: SessionKind; label: string }[] = [
	{ id: 'conversation', label: 'Conversation' },
	{ id: 'terminal', label: 'Terminal' },
];

/** Start a session, as a conversation or in a terminal. The last choice is
 *  where the next one starts. */
function NewSession() {
	const projectId = useShellStore((s) => s.activeProject.id);
	const [kind, setKind] = useState<SessionKind>(lastSessionKind);
	const radios = useRef<(HTMLButtonElement | null)[]>([]);

	const choose = (next: SessionKind) => {
		setKind(next);
		rememberSessionKind(next);
	};

	return (
		<div {...focusMarkerProps('conversation')} className="flex h-full min-h-0 flex-col">
			<div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2">
				<span id="new-session-kind" className="text-xs font-medium text-foreground">
					Open as
				</span>
				<div
					role="radiogroup"
					aria-labelledby="new-session-kind"
					className="inline-flex rounded-md border border-[var(--edge)] bg-[var(--bg-sunken)] p-0.5"
				>
					{KINDS.map((k, i) => (
						// biome-ignore lint/a11y/useSemanticElements: a segmented control, one tab stop, arrows move
						<button
							key={k.id}
							ref={(el) => {
								radios.current[i] = el;
							}}
							type="button"
							role="radio"
							aria-checked={kind === k.id}
							tabIndex={kind === k.id ? 0 : -1}
							onClick={() => choose(k.id)}
							onKeyDown={(e) => {
								if (!/^Arrow(Left|Right|Up|Down)$/.test(e.key)) return;
								e.preventDefault();
								const to = (i + 1) % KINDS.length;
								choose(KINDS[to].id);
								radios.current[to]?.focus();
							}}
							className="min-h-7 rounded-sm px-3 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-foreground aria-checked:bg-[var(--bg-raised)] aria-checked:font-medium aria-checked:text-foreground aria-checked:shadow-[inset_0_0_0_1px_var(--edge)]"
						>
							{k.label}
						</button>
					))}
				</div>
			</div>
			{/* The tab and the choice above already say what this is, so the form's
			    own title is only for screen readers here. */}
			<div className="min-h-0 flex-1 [&_.cvw-new>header]:sr-only">
				{kind === 'conversation' ? (
					<NewConversation projectId={projectId} onCreated={conversationStarted} />
				) : (
					<div className="mx-auto flex max-w-[560px] flex-col items-start gap-3 px-4 py-8">
						<h2 className="m-0 font-[family-name:var(--font-display)] text-[length:var(--text-h1)] font-medium leading-tight">
							Claude in a terminal
						</h2>
						<p className="m-0 max-w-[52ch] text-sm text-muted-foreground">
							Opens Claude's own screen in this tab, in the current project's folder.
						</p>
						<Button
							onClick={() =>
								replaceNewSession({ kind: 'terminal', sessionId: createClaudeTerminalSession() })
							}
						>
							Open terminal
						</Button>
					</div>
				)}
			</div>
		</div>
	);
}
