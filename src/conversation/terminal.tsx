// A conversation in the engine's own screen, in a terminal, and back
// (docs/chat/spec.md §8). Only one side has it at a time; the host sees to
// that. This says where it is, and asks before it moves.

import { SquareTerminal } from 'lucide-react';
import { createContext, useContext, useState } from 'react';

import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogTitle,
} from '@/components/ui/dialog';
import type { ConversationProps, SessionView } from './contract';
import { engineName } from './engine-logo';
import { Btn, clock } from './parts';
import { personOnly } from '@/lib/person-only';

/** How this device shows a terminal; `null` when it can't. */
const Show = createContext<ConversationProps['onShowTerminal'] | null>(null);
export const ShowTerminal = Show.Provider;

const BUSY = new Set(['starting', 'running', 'needs_you']);

/** Whether to offer the terminal at all, and if so why not just now. */
export function terminalOffer(view: SessionView): { blocked: string | null } | null {
	const { session, state, can, problem, capabilities } = view;
	if (!session || !capabilities?.open_in_terminal || state === 'in_terminal') return null;
	if (problem?.kind === 'gone' || problem?.kind === 'refused') return null;
	const name = engineName(session.engine_id);
	let blocked: string | null = null;
	if (!can?.send) {
		blocked =
			can?.reason === 'share_read_only'
				? 'Not available in a shared project'
				: 'This device can only read';
	} else if (problem) blocked = 'Not connected';
	else if (session.archived_at !== null) blocked = 'Bring it back from the archive first';
	else if (state && BUSY.has(state)) blocked = `Available when ${name} finishes`;
	else if (!view.turns.length && !view.hasEarlier) blocked = 'Available after the first message';
	return { blocked };
}

/** What changes about permissions there. The one thing to know before going. */
function ownRules(engine: string, mode: string): string {
	const name = engineName(engine);
	const theirs = `In a terminal ${name}’s own permission rules apply, not Ikenga’s.`;
	if (engine === 'opencode') {
		const plan = mode === 'plan' ? ' Plan only doesn’t apply there.' : '';
		return `${theirs} Unless you have changed them, it runs commands and edits files without asking.${plan}`;
	}
	if (engine === 'claude-code') {
		return `${theirs} It starts in the mode you have chosen here, and that can be changed in its own screen.`;
	}
	if (engine === 'codex') {
		return `${theirs} It can read files and run commands without asking, but not change files or use the network unless you allow it there. Commands you have allowed in Codex before run as usual.`;
	}
	return `${theirs} It may do things there without asking that it asks about here.`;
}

function waiting(view: SessionView): string | null {
	const n = view.queue.length;
	if (!n) return null;
	return n === 1
		? 'Your waiting message stays here, unsent, until you are back.'
		: `Your ${n} waiting messages stay here, unsent, until you are back.`;
}

export function OpenTerminalDialog({
	view,
	open,
	onClose,
	onOpened,
}: {
	view: SessionView;
	open: boolean;
	onClose: () => void;
	onOpened: NonNullable<ConversationProps['onShowTerminal']>;
}) {
	const [opening, setOpening] = useState(false);
	const { session } = view;
	if (!session) return null;
	const name = engineName(session.engine_id);
	const go = async () => {
		setOpening(true);
		const terminal = await view.actions.openTerminal();
		setOpening(false);
		onClose();
		if (terminal) onOpened(terminal, session);
	};
	const stays = waiting(view);
	return (
		<Dialog open={open} onOpenChange={(o) => !o && !opening && onClose()}>
			<DialogContent className="tl-pop sm:max-w-md" showCloseButton={false}>
				<DialogTitle>Continue in a terminal?</DialogTitle>
				<DialogDescription asChild>
					<div className="flex flex-col gap-2">
						<p>{ownRules(session.engine_id, session.mode)}</p>
						<p>
							This conversation can only be read here until {name} has exited there. {name}{' '}
							remembers what is said in the terminal, but it isn’t shown here.
						</p>
						{stays && <p>{stays}</p>}
					</div>
				</DialogDescription>
				<DialogFooter>
					<button type="button" className="tl-btn" disabled={opening} onClick={onClose}>
						Stay here
					</button>
					<button type="button" className="tl-btn pri" disabled={opening} onClick={() => void go()}>
						Open in terminal
					</button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** In place of the composer: where the conversation is, and the way back. */
export function InTerminal({ view, touch }: { view: SessionView; touch: boolean }) {
	const show = useContext(Show);
	const [asking, setAsking] = useState(false);
	const [ending, setEnding] = useState(false);
	const { session, terminal } = view;
	const name = engineName(session?.engine_id);
	const where = terminal?.by.name ? ` from ${terminal.by.name}` : '';
	const opened = terminal ? `Opened${where}, ${clock(terminal.since)}. ` : '';
	const lost = terminal !== null && terminal.pty_id === null;
	const end = async () => {
		setAsking(false);
		setEnding(true);
		await view.actions.takeBack();
		setEnding(false);
	};
	return (
		<>
			<div className="cvw-closed" role="note">
				<SquareTerminal aria-hidden="true" />
				<p>
					This conversation is in a terminal
					<small>
						{opened}
						{lost
							? `That terminal is no longer shown, but ${name} is still running in it.`
							: `You can continue here once ${name} has exited there.`}
					</small>
				</p>
				{show && session && terminal?.pty_id && (
					<Btn onClick={() => show(terminal, session)}>Show terminal</Btn>
				)}
				<Btn off={ending || view.problem !== null} onClick={() => setAsking(true)}>
					Continue here
				</Btn>
			</div>
			{view.refused && (
				<p className="cvw-hint bad" role="alert">
					<span>{view.refused.message}</span>
				</p>
			)}
			<Dialog open={asking} onOpenChange={setAsking}>
				<DialogContent
					className="tl-pop sm:max-w-md"
					data-touch={touch || undefined}
					showCloseButton={false}
				>
					<DialogTitle>End {name} in the terminal?</DialogTitle>
					<DialogDescription>
						{name} is still running there. Ending it stops whatever it is doing now. It remembers
						what was said, and your next message here goes on from that.
					</DialogDescription>
					<DialogFooter>
						<button type="button" className="tl-btn" onClick={() => setAsking(false)}>
							Leave it running
						</button>
						<button type="button" className="tl-btn bad" {...personOnly} onClick={() => void end()}>
							End it and continue here
						</button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}
