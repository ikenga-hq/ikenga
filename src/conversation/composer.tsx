// The foot of a conversation: the queue, and writing the next message
// (docs/chat/spec.md §9.2).
import {
	Archive,
	Info,
	Lock,
	Pause,
	ShieldOff,
	Square,
	SquareTerminal,
	WifiOff,
} from 'lucide-react';
import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';

import { cn } from '@/components/ui/utils';
import { isMac } from '@/lib/platform';
import type { SlashCommand } from '@/lib/transport/chat-client';
import type { ComposerProps, SessionView } from './contract';
import { clearDraft, restoreDraft } from './drafts';
import { EngineMenu } from './engine-menu';
import type { SessionFile } from './files';
import { MessageBox, useAboveKeyboard } from './message-box';
import { NOT_FROM_HERE, SKIP } from './modes';
import { Btn, EngineMark, engineName, openRequests } from './parts';
import { Queue } from './queue';
import { RemoteControl } from './reach';
import { SeeSpending } from './spending';
import { InTerminal } from './terminal';

/** Instead of a composer: why there is none, and the way on. */
function closedBecause(
	view: SessionView,
	touch: boolean
): {
	icon: ReactNode;
	title: string;
	detail: string;
	action?: { label: string; run: () => void };
	/** Drawn in place of all that. */
	body?: ReactNode;
} | null {
	const { session, can, problem, actions } = view;
	const engine = engineName(session?.engine_id);
	const lock = <Lock aria-hidden="true" />;
	if (problem?.kind === 'gone') {
		return {
			icon: <Info aria-hidden="true" />,
			title: 'This conversation is no longer here',
			detail: 'It was deleted, or it isn’t yours to see.',
		};
	}
	if (problem?.kind === 'refused') {
		return { icon: lock, title: 'You can’t open this conversation', detail: problem.message };
	}
	if (can && !can.send) {
		return {
			icon: lock,
			title: 'You can read this conversation, not send to it',
			detail:
				can.reason === 'share_read_only'
					? 'Not available in a shared project.'
					: 'This device is set to Watch.',
		};
	}
	if (session?.archived_at) {
		return {
			icon: <Archive aria-hidden="true" />,
			title: 'This conversation is archived',
			detail: 'Bring it back to continue.',
			action: { label: 'Bring it back', run: () => void actions.archive(false).catch(() => {}) },
		};
	}
	if (view.state === 'in_terminal') {
		return {
			icon: <SquareTerminal aria-hidden="true" />,
			title: 'This conversation is in a terminal',
			detail: `Type there. You can continue here once ${engine} has exited.`,
			body: <InTerminal view={view} touch={touch} />,
		};
	}
	return null;
}

interface Sent {
	text: string;
	files: SessionFile[];
	clientId: string | null;
	/** Earlier messages with the same words are not this one. */
	known: Set<string>;
	refusedBefore: SessionView['refused'];
}

/** Every message the server has, or that is on its way to it. */
function accepted(view: SessionView): string[] {
	return [
		...view.queue.map((q) => q.client_id),
		...view.turns.flatMap((t) => (t.prompt?.clientId ? [t.prompt.clientId] : [])),
		// Commands that Ikenga carried out: they are no turn.
		...view.turns.flatMap((t) =>
			t.items.flatMap((i) => (i.type === 'notice' && i.clientId ? [i.clientId] : []))
		),
	];
}

/** Sending can't say how it went, so watch: a message the server refuses goes
 *  back into the box instead of being lost. */
function useSend(view: SessionView): (text: string, files: SessionFile[]) => void {
	const pending = useRef<Sent[]>([]);
	const sessionId = view.session?.id;

	useEffect(() => {
		if (!sessionId || pending.current.length === 0) return;
		const taken = new Set(accepted(view));
		const flying = new Set(view.sending.map((s) => s.clientId));
		pending.current = pending.current.filter((sent) => {
			if (!sent.clientId) {
				const queued = view.queue.map((q) => ({ clientId: q.client_id, text: q.text }));
				const ran = view.turns.map((t) => ({
					clientId: t.prompt?.clientId ?? null,
					text: t.prompt?.text ?? '',
				}));
				const mine = [...view.sending, ...queued, ...ran].find(
					(m) => m.clientId && m.text === sent.text && !sent.known.has(m.clientId)
				);
				sent.clientId = mine?.clientId ?? null;
			}
			if (sent.clientId && taken.has(sent.clientId)) return false;
			if (sent.clientId && flying.has(sent.clientId)) return true;
			if (view.refused && view.refused !== sent.refusedBefore) {
				restoreDraft(sessionId, sent.text, sent.files);
				return false;
			}
			return true;
		});
	}, [view, sessionId]);

	return (text, files) => {
		if (!sessionId) return;
		pending.current.push({
			text,
			files,
			clientId: null,
			known: new Set([...accepted(view), ...view.sending.map((s) => s.clientId)]),
			refusedBefore: view.refused,
		});
		clearDraft(sessionId);
		view.actions.send(text, files);
	};
}

/** Not again sooner than this, however fast somebody writes. */
const PREPARE_EVERY_MS = 30_000;

/** Have the engine ready when the message comes: once when the conversation is
 *  opened here and can be seen, and when somebody writes after a break, by
 *  when it may have stopped. Answers when somebody writes. */
function usePrepare(
	foot: RefObject<HTMLElement | null>,
	id: string | null,
	prepare: () => void
): () => void {
	const last = useRef(Number.NEGATIVE_INFINITY);
	const now = useRef(prepare);
	now.current = prepare;

	useEffect(() => {
		const el = foot.current;
		if (!id || !el) return;
		const ask = () => {
			last.current = Date.now();
			now.current();
		};
		if (typeof IntersectionObserver === 'undefined') {
			ask();
			return;
		}
		// Tabs behind others come back with the app: they wait to be looked at.
		const seen = new IntersectionObserver((entries) => {
			if (!entries.some((e) => e.isIntersecting)) return;
			seen.disconnect();
			ask();
		});
		seen.observe(el);
		return () => seen.disconnect();
	}, [foot, id]);

	return () => {
		if (Date.now() - last.current < PREPARE_EVERY_MS) return;
		last.current = Date.now();
		now.current();
	};
}

/** The ones that let something else in are for who may approve, and need the
 *  person's own sign-in (docs/chat/spec.md §5.8). */
const LETS_IN = ['remote-control', 'chrome'];

function usable({ commands = [], can, session }: SessionView): SlashCommand[] {
	if (can?.set_mode && session?.account !== 'shared') return commands;
	return commands.filter((c) => !LETS_IN.includes(c.name));
}

export function Composer({ view, touch }: ComposerProps) {
	const { session, state, capabilities, can, problem, actions } = view;
	const foot = useRef<HTMLElement>(null);
	const input = useRef<HTMLTextAreaElement>(null);
	const [stopping, setStopping] = useState<number | null>(null);
	const send = useSend(view);
	useAboveKeyboard(foot, touch);

	const engine = engineName(session?.engine_id);
	const busy = state === 'running' || state === 'needs_you' || state === 'starting';
	const connected = !problem && can !== null && session !== null;
	const closed = closedBecause(view, touch);
	const writing = usePrepare(foot, connected && !closed && session ? session.id : null, () => {
		if (!busy) actions.prepare();
	});

	// A refused stop can be tried again; a new turn has its own.
	const isStopping = busy && stopping !== null && stopping === view.turnStartedAt;
	useEffect(() => {
		if (view.refused || !busy) setStopping(null);
	}, [view.refused, busy]);

	const stop = () => {
		if (!busy || !connected || isStopping) return;
		setStopping(view.turnStartedAt);
		actions.stop();
		if (!touch) input.current?.focus({ preventScroll: true });
	};

	// One main button on screen: an open request this person can answer has it.
	const asked = view.turns
		.flatMap((t) => openRequests(t.items))
		.some((r) => ('questions' in r ? can?.send : can?.set_mode));

	const shell = (children: ReactNode) => (
		<footer ref={foot} className={cn('cvw-foot', touch && 'cvw-touch')}>
			<div className="in">
				<Queue
					view={view}
					connected={connected}
					editable={!closed}
					onEmptied={() => input.current?.focus({ preventScroll: true })}
				/>
				{session?.mode === SKIP && (
					<div className="cvw-skips" role="note">
						<ShieldOff aria-hidden="true" />
						<span>{engine} runs everything here without asking.</span>
						{can?.set_mode && (
							<Btn off={!connected} onClick={() => actions.setMode('default')}>
								Ask first again
							</Btn>
						)}
					</div>
				)}
				{!closed && <RemoteControl view={view} connected={connected} />}
				{children}
				{view.refused && !closed && (
					<p className="cvw-hint bad" role="alert">
						<Info aria-hidden="true" />
						<span>{view.refused.message}</span>
						<SeeSpending code={view.refused.code} />
					</p>
				)}
			</div>
		</footer>
	);

	if (closed?.body) return shell(closed.body);
	if (closed) {
		return shell(
			<div className="cvw-closed" role="note">
				{closed.icon}
				<p>
					{closed.title}
					<small>{closed.detail}</small>
				</p>
				{closed.action && <Btn onClick={closed.action.run}>{closed.action.label}</Btn>}
			</div>
		);
	}

	const blocked =
		problem?.kind === 'offline'
			? 'You’re offline. Your draft stays on this device until you press Send.'
			: problem
				? 'Not connected. Your draft stays on this device until you press Send.'
				: connected
					? null
					: 'Still opening the conversation.';
	const commands = usable(view);
	const mod = isMac ? '⌘' : 'Ctrl+';

	return shell(
		session ? (
			<MessageBox
				key={session.id}
				draftId={session.id}
				sessionId={session.id}
				root={session.cwd}
				commands={commands}
				foot={foot}
				input={input}
				touch={touch}
				label={`Message ${engine}`}
				placeholder={busy ? 'Queue a message for the next turn' : `Message ${engine}`}
				lead={
					state === 'parked' && (
						<>
							<Pause aria-hidden="true" />
							<span>{engine} is paused. Your next message starts it again.</span>
						</>
					)
				}
				tools={
					<>
						<span className="cvw-with">
							<EngineMark engine={session.engine_id} />
							{engine}
						</span>
						{capabilities && (
							<EngineMenu
								engine={session.engine_id}
								cwd={session.cwd}
								account={session.account ?? null}
								model={session.model}
								canSetModel={capabilities.set_model}
								onModel={actions.setModel}
								effort={session.effort ?? null}
								efforts={capabilities.efforts ?? []}
								onEffort={actions.setEffort}
								mode={session.mode}
								modes={capabilities.modes}
								modeBlocked={(m) => {
									if (!can?.set_mode) return 'Changing this needs permission to approve.';
									return m === SKIP && !can.skip_everything ? NOT_FROM_HERE : null;
								}}
								onMode={actions.setMode}
								others={{
									onEngine: actions.switchEngine,
									shares: session.shares,
									blocked: busy ? `Once ${engine} has finished, or when you stop it.` : null,
									fresh: view.turns.length === 0 && !view.hasEarlier,
								}}
								touch={touch}
								disabled={!connected}
							/>
						)}
					</>
				}
				stop={
					busy && (
						<Btn off={!connected || isStopping} onClick={stop}>
							<Square aria-hidden="true" />
							Stop
						</Btn>
					)
				}
				send={busy ? 'Queue' : 'Send'}
				main={!asked}
				blocked={blocked}
				blockedIcon={problem ? <WifiOff aria-hidden="true" /> : undefined}
				keys={`Enter to ${busy ? 'queue' : 'send'}, Shift+Enter for a new line${busy ? `, ${mod}. to stop` : ''}`}
				onWriting={writing}
				onSend={send}
			/>
		) : (
			// The place is kept while it opens. There is no draft to show until it
			// is known whose this is.
			<div className="cvw-box-in opening" aria-hidden="true" />
		)
	);
}
