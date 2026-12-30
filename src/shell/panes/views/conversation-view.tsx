// A conversation as a pane (docs/chat/spec.md §9.3). Drawing it is
// `src/conversation`; this gives it a place: files beside it, popping out,
// leaving when it was deleted, and the screen a session is started from.

import { useQuery } from '@tanstack/react-query';
import { MessageSquareOff } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';

import { useAccountChoice } from '@/components/ai-accounts/use-account-choice';
import { Button } from '@/components/ui/button';
import { FeedbackState } from '@/components/ui/feedback-state';
import { cn } from '@/components/ui/utils';
import { Conversation } from '@/conversation/conversation';
import { engineName } from '@/conversation/engine-logo';
import { NewConversation } from '@/conversation/new-conversation';
import { focusMarkerProps } from '@/lib/keymap/context-keys';
import { usePaneStore } from '@/lib/panes/pane-store';
import { queryKeys } from '@/lib/query-keys';
import { useShellStore } from '@/lib/shell/shell-store';
import { SPENDING_ROUTE } from '@/lib/spending';
import { type AiAccount, sessionList } from '@/lib/tauri-cmd';
import { currentShare } from '@/lib/transport';
import { useIsSurfaceDetached } from '@/lib/window/detached-surfaces';
import {
	closeConversation,
	conversationStarted,
	conversationSurfaceId,
	hasConversationTab,
	openFileBeside,
	replaceNewSession,
} from '@/shell/conversations/open';
import {
	conversationTitle,
	lastSessionKind,
	NEW_CONVERSATION,
	rememberSessionKind,
	type SessionKind,
	STATE_WORD,
	useConversationsEnabled,
} from '@/shell/conversations/store';
import { useConversationSync } from '@/shell/conversations/sync';
import { showConversationTerminal } from '@/shell/conversations/terminal';
import { closeReplay, openReplay, useReplayOpen } from '@/shell/replay/kept';
import { ConversationReplay } from '@/shell/replay/replay';
import { SELECT } from '@/shell/settings/section';
import { createClaudeTerminalSession } from '@/terminal/single-terminal';

import { DetachedSurfacePlaceholder } from './detached-placeholder';

/** Beside the conversation, which stays open. */
const showSpending = () => {
	const { focusedId, addTab } = usePaneStore.getState();
	addTab(focusedId, { kind: 'route', path: SPENDING_ROUTE });
};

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
	const replaying = useReplayOpen(surfaceId);
	// Opened again after its tab was closed, it is the conversation.
	useEffect(
		() => () => {
			setTimeout(() => {
				if (!hasConversationTab(sessionId)) closeReplay(surfaceId);
			});
		},
		[sessionId, surfaceId]
	);
	const pane = useRef<HTMLDivElement>(null);
	const isOne = sessionId !== NEW_CONVERSATION && !detached;
	// The owner's alone: whom it is shared with can read it, not replay it.
	const mayReplay = isOne && currentShare() === null;
	const replay = replaying && mayReplay && (
		<PaneReplay
			sessionId={sessionId}
			onOpenFile={(path) => openFileBeside(paneId, path)}
			onBack={() => {
				closeReplay(surfaceId);
				requestAnimationFrame(() => {
					const back = pane.current?.querySelector<HTMLElement>(
						'[data-replay-from], .tl-head button'
					);
					back?.focus({ preventScroll: true });
				});
			}}
			backTo={enabled ? 'Conversation' : 'Back'}
		/>
	);

	if (!enabled) {
		return replay ? (
			<div ref={pane} className="h-full min-h-0">
				{replay}
			</div>
		) : (
			<div ref={pane} className="h-full min-h-0">
				<FeedbackState
					variant="empty"
					fill
					icon={MessageSquareOff}
					heading="Conversations are off"
					body="Nothing was deleted. Turn them on again in Settings to read this one."
					action={
						<div className="flex flex-wrap justify-center gap-2">
							<Button
								size="sm"
								onClick={() =>
									usePaneStore.getState().addTab(paneId, {
										kind: 'route',
										path: '/settings/engines?show=workspace.conversations',
									})
								}
							>
								Open Settings
							</Button>
							{mayReplay && (
								<Button
									size="sm"
									variant="outline"
									data-replay-from
									onClick={() => openReplay(surfaceId)}
								>
									Replay
								</Button>
							)}
						</div>
					}
				/>
			</div>
		);
	}
	if (sessionId === NEW_CONVERSATION) return <NewSession />;
	if (detached) return <DetachedSurfacePlaceholder surfaceId={surfaceId} noun="conversation" />;
	return (
		<div ref={pane} {...focusMarkerProps('conversation')} className="relative h-full min-h-0">
			{/* The conversation stays as it is below, with what is being written. */}
			{replay && <div className="absolute inset-0 z-[60]">{replay}</div>}
			<div className="h-full min-h-0" inert={Boolean(replay)}>
				<Conversation
					sessionId={sessionId}
					onReplay={mayReplay ? () => openReplay(surfaceId) : undefined}
					onOpenFiles={(files, index) => {
						const file = files[index];
						// Attachments open over the conversation: the file routes, and so
						// the viewer pane, can't read them.
						if (file && file.attachmentId === null) openFileBeside(paneId, file.path);
					}}
					onShowTerminal={(terminal, session) =>
						showConversationTerminal(terminal, session, paneId)
					}
					onShowSpending={showSpending}
					onGone={() => closeConversation(sessionId)}
				/>
			</div>
		</div>
	);
}

/** What is known of a conversation comes from the list of them: opening it would do more than look. */
function PaneReplay({
	sessionId,
	onOpenFile,
	onBack,
	backTo,
}: {
	sessionId: string;
	onOpenFile: (path: string) => void;
	onBack: () => void;
	backTo: string;
}) {
	const rows = useQuery({
		queryKey: queryKeys.replay.conversation(sessionId),
		queryFn: async () => {
			const all = await Promise.all(
				[false, true].map((archived) => sessionList({ archived, limit: 500 }))
			);
			return all.flat().find((r) => r.id === sessionId) ?? null;
		},
		refetchInterval: 4000,
	});
	const row = rows.data ?? null;
	const live = row !== null && ['starting', 'running', 'needs_you'].includes(row.state);
	const word = row ? (row.archived_at === null ? STATE_WORD[row.state] : 'archived') : '';
	return (
		<ConversationReplay
			conversation={sessionId}
			name={row ? conversationTitle(row) : 'Conversation'}
			cwd={row?.cwd ?? null}
			model={row?.model ?? null}
			engine={row ? engineName(row.engine_id) : 'The engine'}
			state={word.charAt(0).toUpperCase() + word.slice(1)}
			live={live}
			follow={row?.archived_at === null}
			onOpenFile={onOpenFile}
			views={[{ label: backTo, go: onBack }]}
		/>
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
					<NewConversation
						projectId={projectId}
						onCreated={conversationStarted}
						onShowSpending={showSpending}
					/>
				) : (
					<NewTerminal />
				)}
			</div>
		</div>
	);
}

function NewTerminal() {
	const id = useId();
	const paid = useAccountChoice('anthropic');
	return (
		<div className="mx-auto flex max-w-[560px] flex-col items-start gap-3 px-4 py-8">
			<h2 className="m-0 font-[family-name:var(--font-display)] text-[length:var(--text-h1)] font-medium leading-tight">
				Claude in a terminal
			</h2>
			<p className="m-0 max-w-[52ch] text-sm text-muted-foreground">
				Opens Claude's own screen in this tab, in the current project's folder.
			</p>
			{paid.offered && (
				<div className="flex w-full min-w-0 flex-col gap-1">
					<label htmlFor={id} className="text-xs font-medium text-foreground">
						Runs on
					</label>
					<select
						id={id}
						value={paid.account ?? undefined}
						aria-describedby={`${id}-about`}
						onChange={(e) => paid.choose(e.target.value as AiAccount)}
						className={cn(SELECT, 'w-full')}
					>
						{paid.options.map((o) => (
							<option key={o.value} value={o.value}>
								{o.label}
							</option>
						))}
					</select>
					<p id={`${id}-about`} role="status" className="m-0 text-xs text-muted-foreground">
						{paid.about}
					</p>
				</div>
			)}
			<Button
				onClick={() =>
					replaceNewSession({
						kind: 'terminal',
						sessionId: createClaudeTerminalSession(paid.account ? { account: paid.account } : {}),
					})
				}
			>
				Open terminal
			</Button>
		</div>
	);
}
