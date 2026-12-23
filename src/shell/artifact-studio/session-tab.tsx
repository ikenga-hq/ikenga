// The studio's first tab: the session comments go to, and the comments. What it
// is doing and what it asks, never what it says (ADR-021).

import { ArrowLeft } from 'lucide-react';
import { useState } from 'react';
import { PanelButton } from '@/components/ui/panel-button';
import { usePaneStore } from '@/lib/panes/pane-store';
import { toast } from '@/lib/toast';
import { useDetachedSurfaces } from '@/lib/window/detached-surfaces';
import { forgetText, keepText, keptText } from '@/lib/work-lists/kept-text';
import { errorText } from '@/lib/work-lists/words';
import { mountOfTerminal, openSessionInPane } from '@/shell/companion/seat-actions';
import { RecentTools, Requests, type Subject } from '@/shell/companion/session-panel';
import { StateMark } from '@/shell/notifications/needs-you-row';
import { FIELD } from '@/shell/work-lists/page';
import { NO_LOG, useSessionLogStore } from '@/terminal/session-log';
import { useTerminalStore } from '@/terminal/session-store';
import { CommentList } from './comment-list';
import { type useComments, WHOLE_PAGE } from './comments';
import { asksYou, type Place, placeName, type SessionPlace, type useSendTo } from './send-to';
import { SendToMenu } from './send-to-menu';
import { StudioTerminal } from './studio-terminal';
import { usePostComment } from './use-post-comment';

function Session({
	session,
	now,
	onOpen,
}: {
	session: SessionPlace;
	now: number;
	onOpen: () => void;
}) {
	const log = useSessionLogStore((s) => s.byTerminal[session.id]) ?? NO_LOG;
	const tab = useTerminalStore((s) => s.tabs.find((t) => t.id === session.id));
	const subject: Subject = {
		key: `session:${session.id}`,
		ref: session.id,
		name: session.name,
		engineId: 'claude-code',
		root: tab?.spec.cwd,
	};
	const { group, spoken } = session.state;
	return (
		<>
			<div className="flex flex-col gap-1 border-b border-border-soft py-2 pl-4 pr-2">
				<div className="flex items-center gap-2">
					<p className="flex min-w-0 flex-1 items-center gap-2 text-[13px] text-foreground">
						<StateMark
							kind={
								!session.ready
									? 'done'
									: group === 'needs'
										? 'waiting'
										: group === 'working'
											? 'working'
											: 'done'
							}
						/>
						<span className="font-medium">{session.name}</span>
						<span className="min-w-0 flex-1 truncate text-muted-foreground">
							{session.ready ? spoken : 'not running'}
						</span>
					</p>
					<PanelButton kind="quiet" onClick={onOpen}>
						Open terminal
					</PanelButton>
				</div>
				{!session.ready && (
					<p className="text-xs text-muted-foreground">
						Claude isn’t running in it now. Start it there, or send comments somewhere else.
					</p>
				)}
			</div>
			<div className="pt-3 empty:hidden">
				<Requests subject={subject} state={session.state} now={now} />
			</div>
			{log.tools.length > 0 && <RecentTools subject={subject} log={log} />}
		</>
	);
}

/** A comment on the page as a whole. */
function SayBox({
	path,
	to,
	sessions,
	onChoose,
}: {
	path: string;
	to: Place;
	sessions: readonly SessionPlace[];
	onChoose: (p: Place) => void;
}) {
	const key = `comment.${path}|${WHOLE_PAGE}`;
	const [text, setText] = useState(() => keptText<string>(key) ?? '');
	const { post, busy, mayNotSend, mayNotComment } = usePostComment(path);
	if (mayNotComment) return null;
	const write = (next: string) => {
		setText(next);
		if (next.trim()) keepText(key, next);
		else forgetText(key);
	};
	const send = async () => {
		if (busy || !text.trim()) return;
		try {
			const done = await post({ selector: WHOLE_PAGE, text: text.trim() }, to);
			write('');
			toast({ label: done.said, variant: done.sent ? undefined : 'error' });
		} catch (e) {
			toast({ label: `Not saved: ${errorText(e)}`, variant: 'error' });
		}
	};
	return (
		<form
			className="flex shrink-0 flex-col gap-2 border-t border-border p-3"
			onSubmit={(e) => {
				e.preventDefault();
				void send();
			}}
		>
			<input
				aria-label="Comment on the whole page"
				placeholder="Change something else"
				value={text}
				onChange={(e) => write(e.target.value)}
				className={`${FIELD} h-9`}
			/>
			<div className="flex min-w-0 items-center justify-end gap-1">
				{!mayNotSend && <SendToMenu to={to} sessions={sessions} onChoose={onChoose} />}
				<PanelButton type="submit" kind="outline" disabled={busy || !text.trim()}>
					{busy ? 'Sending…' : mayNotSend ? 'Save' : to.kind === 'copy' ? 'Copy' : 'Send'}
				</PanelButton>
			</div>
			{!mayNotSend && asksYou(to) && text.trim() && (
				<p className="text-xs text-muted-foreground">
					{placeName(to)} is waiting for your answer. This goes to it after that.
				</p>
			)}
		</form>
	);
}

export function SessionTab({
	path,
	paneId,
	comments,
	sending,
	picked,
	missing,
	onPick,
}: {
	path: string;
	paneId: string;
	comments: ReturnType<typeof useComments>;
	sending: ReturnType<typeof useSendTo>;
	picked: number | null;
	missing: readonly number[];
	onPick: (id: number | null) => void;
}) {
	const { to, sessions, choose, place, now, linked } = sending;
	// Its terminal can be shown in here: the wizard hands it over like that, and
	// so does "Open terminal" when no pane has it.
	const shownHere = useTerminalStore((s) =>
		s.tabs.some((t) => t.id === linked && t.owner.kind === 'studio' && t.owner.paneId === paneId)
	);
	const giveBack = () => linked && useTerminalStore.getState().detachFromStudio(linked);

	const openTerminal = (s: SessionPlace) => {
		const mount = mountOfTerminal(
			s.id,
			usePaneStore.getState().root,
			useDetachedSurfaces.getState().surfaceToWindow,
			s.ptyId
		);
		if (mount.where !== 'none') {
			openSessionInPane(s.id);
			return;
		}
		usePaneStore.getState().setStudioAttachedTerminal(paneId, s.id);
		useTerminalStore.getState().attachToStudio(s.id, paneId, path, { force: true });
	};

	if (shownHere && linked) {
		return (
			<div className="flex h-full flex-col">
				<div className="shrink-0 border-b border-border p-2">
					<PanelButton kind="quiet" onClick={giveBack}>
						<ArrowLeft aria-hidden className="mr-1.5 h-4 w-4" />
						Back to comments
					</PanelButton>
				</div>
				<div className="min-h-0 flex-1">
					<StudioTerminal terminalId={linked} />
				</div>
			</div>
		);
	}
	return (
		<div className="flex h-full flex-col">
			<div className="min-h-0 flex-1 overflow-y-auto">
				{to.kind === 'session' && (
					<Session session={to} now={now} onOpen={() => openTerminal(to)} />
				)}
				<CommentList
					comments={comments}
					to={to}
					place={place}
					now={now}
					picked={picked}
					missing={missing}
					onPick={onPick}
				/>
			</div>
			<SayBox key={path} path={path} to={to} sessions={sessions} onChoose={(p) => void choose(p)} />
		</div>
	);
}
