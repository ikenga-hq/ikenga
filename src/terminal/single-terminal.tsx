import { useEffect, useState } from 'react';
import { TerminalSquare } from 'lucide-react';
import { EmptyState } from '@/components/states';
import { defaultShellArgv } from '@/lib/platform';
import { activeProjectCwd } from '@/lib/shell/active-project-cwd';
import { buildClaudeWrappedCmd, type AgentWrapOpts } from './claude-wrap';
import type { Pty } from './pty-bridge';
import { getPty } from './pty-registry';
import {
	canResumeTab,
	makeTerminalId,
	openTabPty,
	useTerminalStore,
	type TerminalTab,
} from './session-store';
import { EndedBar, nameInWords, OverNotice, overOf } from './terminal-over';
import { XTermHost } from './xterm-host';

interface SingleTerminalProps {
	sessionId: string;
	/** Whether the pane hosting this terminal currently has focus. Threaded
	 *  through to `XTermHost` so a cache-hit remount (see xterm-host.tsx's
	 *  module-scope xterm cache) only steals DOM focus when the user is
	 *  actually looking at this pane. Optional — callers that don't track
	 *  pane focus (e.g. Studio's terminal mount) simply never auto-focus on
	 *  a reparent, matching today's behavior for that call site. */
	isFocused?: boolean;
	/**
	 * T-3a (reclaim half of T-2, plans/multi-window): opt-in, one-shot repaint
	 * nudge for THIS mount, forwarded verbatim to `XTermHost`'s `nudgeOnAttach`
	 * (see xterm-host.tsx for the wobble itself). Only `terminal-view.tsx`
	 * passes `true`, and only on the render where a detached surface was just
	 * reclaimed — every other caller (Studio's terminal mount included) omits
	 * it, so it defaults to `undefined`/falsy and this prop changes nothing
	 * for them.
	 */
	nudgeOnAttach?: boolean;
	/** The seat it sits in, for what is said about it. */
	seatName?: string | null;
}

// Hosts exactly one PTY inside a pane tab. The session record (cwd, cmd,
// title, status) lives in the terminal-store; the live PTY lives in the
// module-level registry so it survives pane-tree remounts.
export function SingleTerminal({
	sessionId,
	isFocused,
	nudgeOnAttach,
	seatName,
}: SingleTerminalProps) {
	const tab = useTerminalStore((s) => s.tabs.find((t) => t.id === sessionId));
	const setStatus = useTerminalStore((s) => s.setStatus);
	const failStart = useTerminalStore((s) => s.failStart);
	const setPtyId = useTerminalStore((s) => s.setPtyId);
	const setClaudeSessionId = useTerminalStore((s) => s.setClaudeSessionId);
	const resumeConversation = useTerminalStore((s) => s.resumeConversation);

	const setClosed = useTerminalStore((s) => s.setClosed);

	// It is in view again, whichever way it was opened.
	useEffect(() => setClosed(sessionId, false), [sessionId, setClosed]);

	const [pty, setPty] = useState<Pty | null>(() => getPty(sessionId) ?? null);
	const [sessionLost, setSessionLost] = useState(false);

	// Spawn / attach lifecycle. Three cases:
	//
	// 1. `tab.ptyId` set, no local pty — the PTY survived a refresh or was
	//    restored from DB. Attach to the live PTY.
	// 2. `tab.status === 'spawning'` — spawn a new PTY, rebuilding the claude
	//    argv with `--resume <claudeSessionId>` if we have one.
	// 3. Otherwise (exited/error, or stopped by a restart of Ikenga) — say what happened (`terminal-over.tsx`).
	//
	// `openTabPty` is single-flight per tab and owns registration + exit
	// wiring, so this effect re-running (it depends on `tab`, which every
	// store write replaces) or racing the rehydrate auto-resume just joins the
	// same open. A cancelled run only skips `setPty`; it must NOT dispose the
	// PTY — the registry owns it, and the next run picks it up.
	useEffect(() => {
		if (!tab || pty) return;
		const shouldAttach = Boolean(tab.ptyId);
		if (!shouldAttach && tab.status !== 'spawning') return;

		let cancelled = false;
		openTabPty(tab)
			.then((p) => {
				if (!cancelled) setPty(p);
			})
			.catch((err) => {
				if (cancelled) return;
				console.error('[single-terminal] spawn/attach failed', err);
				setPtyId(sessionId, null);
				if (shouldAttach) {
					setSessionLost(true);
					setStatus(sessionId, 'error');
				} else {
					failStart(sessionId, err instanceof Error ? err.message : String(err));
				}
			});

		return () => {
			cancelled = true;
		};
	}, [tab, pty, sessionId, setPtyId, setStatus, failStart]);

	// Manual respawn — when status flips back to 'spawning', clear the
	// lost-session flag and any exited PTY so the effect above opens a new one.
	useEffect(() => {
		if (tab?.status === 'spawning') {
			ended.delete(sessionId);
			setSessionLost(false);
			setPtyId(sessionId, null);
			if (pty?.exited || !pty) setPty(getPty(sessionId) ?? null);
		}
	}, [tab?.status, pty, sessionId, setPtyId]);

	// Its text stays readable when the pane shows something else for a while. By
	// the tab, not by the PTY's own exit: whoever hears of that first disposes it,
	// and with it everyone else who listens.
	const isOver = tab?.status === 'exited' || tab?.status === 'error';
	useEffect(() => {
		if (pty && isOver) ended.set(sessionId, pty);
	}, [pty, isOver, sessionId]);

	// The claude session id (SessionStart / SessionEnd) is captured by the
	// store-level hooks listener in session-store.ts, mounted or not.

	if (!tab) {
		return <Centered text={`Terminal session ${sessionId.slice(0, 8)}… not found.`} />;
	}
	const { conversationId } = tab.spec;
	const over = overOf(tab, sessionLost);
	const text = pty ?? (over ? ended.get(sessionId) : undefined);
	const shown = text && (
		<XTermHost pty={text} sessionId={sessionId} focused={isFocused} nudgeOnAttach={nudgeOnAttach} />
	);
	if (!over) {
		return shown ?? <Centered text={`Starting ${displayCmd(tab).join(' ')}…`} />;
	}
	if (conversationId) {
		if (shown && pty) return shown;
		return (
			<EmptyState
				data-state="terminal-exited"
				icon={TerminalSquare}
				heading="This terminal has closed"
				body="Its conversation is back in Ikenga, and goes on there."
				fill
				action={{
					label: 'Open the conversation',
					onClick: () =>
						void import('@/shell/conversations/open').then((m) =>
							m.openConversation(conversationId)
						),
				}}
			/>
		);
	}
	// Starting over drops the conversation, so it is only ever what a button
	// with those words does.
	const fresh = () => {
		setSessionLost(false);
		setPtyId(sessionId, null);
		setClaudeSessionId(sessionId, null);
		setStatus(sessionId, 'spawning');
	};
	const resume = canResumeTab(tab)
		? () => {
				setSessionLost(false);
				resumeConversation(sessionId);
			}
		: undefined;
	const acts = { tab, name: nameInWords(tab, seatName), resume, fresh };
	if (!shown) return <OverNotice over={over} {...acts} />;
	return (
		<div className="flex h-full w-full flex-col">
			<div className="relative min-h-0 flex-1">{shown}</div>
			<EndedBar over={over} {...acts} />
		</div>
	);
}

/** The PTYs of terminals that ended here, for as long as their tab is kept: what
 *  they printed can still be read. */
const ended = new Map<string, Pty>();
useTerminalStore.subscribe((s) => {
	for (const id of ended.keys()) if (!s.tabs.some((t) => t.id === id)) ended.delete(id);
});

function displayCmd(tab: TerminalTab): string[] {
	if (tab.spec.wrap) {
		// Show the user the resolved claude invocation (without the bash wrapper chrome).
		return [
			tab.spec.wrap.engine ?? 'claude',
			...(tab.spec.wrap.prompt ? [tab.spec.wrap.prompt] : []),
		];
	}
	return tab.spec.cmd;
}

interface CenteredProps {
	text?: string;
	className?: string;
	children?: React.ReactNode;
}

function Centered({ text, className, children }: CenteredProps) {
	return (
		<div
			className={`flex h-full w-full items-center justify-center bg-background p-6 text-center text-xs text-muted-foreground ${className ?? ''}`}
		>
			<div>{text ?? children}</div>
		</div>
	);
}

// Helper to create a new plain terminal session and return its id. Caller wires
// it into a pane tab via paneStore.addTab(focusedId, { kind: 'terminal',
// sessionId: id }).
export function createTerminalSession(opts?: {
	cwd?: string;
	cmd?: string[];
	title?: string;
}): string {
	const cwd = opts?.cwd ?? activeProjectCwd();
	const cmd = opts?.cmd ?? defaultShellArgv();
	return useTerminalStore.getState().add({ cwd, cmd }, opts?.title);
}

// Helper to create a new Claude terminal session with a stable id, so the
// per-terminal hook settings file can be determined before the PTY spawns.
export function createClaudeTerminalSession(
	opts: AgentWrapOpts = {},
	title = opts.prompt ? 'claude' : 'claude'
): string {
	const id = makeTerminalId();
	const cwd = opts.cwd ?? activeProjectCwd();
	// WP-11: a Claude terminal is an everyday pane unless the caller says
	// otherwise (`plan`), so it launches on the catalog's pane model when no
	// model is chosen. Stored on the wrap so a respawn keeps the role.
	const wrap: AgentWrapOpts = {
		...opts,
		role: opts.role ?? 'pane',
		terminalId: id,
		resumeSessionId: null,
	};
	const cmd = buildClaudeWrappedCmd(wrap);
	return useTerminalStore.getState().add({ cwd, cmd, wrap }, title, id);
}
