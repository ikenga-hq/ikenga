// Dispatch bar — spec §3.10 #62–#65, §5.3. The Companion's ONE text input
// (ADR-021): it sends to the resolved target and clears. It never renders a
// response — output lives in the terminal pane.
//
// Home mounts the same bar in its own look, only while the Companion's is not
// on screen (`home/instruction-box.tsx`): one draft, one target, one box.

import { Asterisk, SendHorizontal } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { cn } from '@/components/ui/utils';
import { focusMarkerProps } from '@/lib/keymap/context-keys';
import { resolveHostedKeypress } from '@/lib/keymap/dispatcher';
import { findEntry, labelFor } from '@/lib/keymap/registry';
import { terminalOf, useNeedsYou } from '@/lib/queries/needs-you';
import { useSeats } from '@/lib/queries/seats';
import { type CompanionTarget, useShellStore } from '@/lib/shell/shell-store';
import { ptyForeground } from '@/lib/tauri-cmd';
import { agentCliOf, CANT_TELL, cantTell as isUnreadable } from '@/terminal/agent-cli';
import { useTerminalStore } from '@/terminal/session-store';
import { useCompanionStore } from './companion-store';
import { currentDispatchContext, resolveTarget, targetEngineId } from './resolve-target';
import { applyTarget, openSessionInPane, sameTarget, targetFor } from './seat-actions';
import { atName, seatSendHint, seatSessionRef } from './seat-model';
import type { SeatRoster } from './seat-roster';
import { sessionName } from './seat-sessions';
import { TargetPicker } from './target-picker';

/** Below this, a send shows no loading state at all (spec §1.2: no flash). */
const LOADING_DELAY_MS = 150;

// Per-target recall stacks (`↑` recalls the previous dispatch). Session-only.
const recall = new Map<string, string[]>();

function targetKey(t: CompanionTarget): string {
	switch (t.kind) {
		case 'session':
			return `session:${t.session_id}`;
		// G-SEATS §9.1: keyed by seat, so recall survives a change of session.
		case 'seat':
			return `seat:${t.seat_id}`;
		case 'new':
		case 'persistent':
			return `${t.kind}:${t.engine_id ?? ''}`;
	}
}

/** Hosted command → dispatch mode (§4.6). */
const DISPATCH_MODE: Readonly<Record<string, 'target' | 'new' | 'persistent'>> = {
	'companion.send': 'target',
	'companion.new-run': 'new',
	'companion.persistent-run': 'persistent',
};

/** What ↵ does for the current target — the hint row's first item (D-09). */
export function sendHintFor(target: CompanionTarget, roster: Pick<SeatRoster, 'seats'>): string {
	switch (target.kind) {
		case 'seat': {
			const seat = roster.seats.find((s) => s.id === target.seat_id);
			if (!seat) return 'send';
			const ref = seatSessionRef(seat);
			return seatSendHint(seat, ref ? sessionName(ref) : null);
		}
		case 'session':
			return `send to ${sessionName(target.session_id)}`;
		case 'new':
			return `start a ${target.engine_id ?? 'new'} session`;
		case 'persistent':
			return 'start a persistent run';
	}
}

/** The input's placeholder: `Dispatch to @lead…` for a seat. */
export function placeholderFor(target: CompanionTarget, roster: Pick<SeatRoster, 'seats'>): string {
	if (target.kind === 'seat') {
		const seat = roster.seats.find((s) => s.id === target.seat_id);
		if (seat) return `Dispatch to ${atName(seat.name)}…`;
	}
	return 'Dispatch an instruction…';
}

/**
 * The terminal whose prompt is up where this target would type, or `null`.
 * Text sent there would answer the prompt (its Enter picks the highlighted
 * choice), so nothing is sent until it is answered. A request the app holds
 * is answered here with Allow or Deny and leaves the terminal's input alone.
 */
export function useAskingTerminal(
	target: CompanionTarget,
	roster: Pick<SeatRoster, 'seats'>
): string | null {
	const { rows } = useNeedsYou();
	const seat = target.kind === 'seat' ? roster.seats.find((s) => s.id === target.seat_id) : null;
	const id =
		target.kind === 'session'
			? target.session_id
			: seat && seat.status !== 'vacant' && seat.session?.kind === 'terminal'
				? seat.session.terminal_id
				: null;
	const promptUp = useTerminalStore((s) =>
		Boolean(id && s.tabs.find((t) => t.id === id)?.permissionPending)
	);
	if (!id) return null;
	const asks = rows.filter((r) => r.kind === 'permission' && terminalOf(r) === id);
	const kindOf = (r: (typeof asks)[number]) => (r.action as { kind?: string } | null)?.kind;
	if (asks.some((r) => kindOf(r) === 'open.terminal')) return id;
	return promptUp && !asks.some((r) => kindOf(r) === 'permission.decide') ? id : null;
}

/** Without an answer from the terminal, it isn't known. */
const notSent = (error: string) => (error.includes('confirm it') ? error : `Not sent: ${error}`);

/** Whether the message would go to an agent whose requests Ikenga can't see. */
function useCantTell(target: CompanionTarget, roster: Pick<SeatRoster, 'seats'>): boolean {
	const seat = target.kind === 'seat' ? roster.seats.find((s) => s.id === target.seat_id) : null;
	const id =
		target.kind === 'session'
			? target.session_id
			: seat?.session?.kind === 'terminal'
				? seat.session.terminal_id
				: null;
	const tab = useTerminalStore((s) => s.tabs.find((t) => t.id === id));
	const running = tab?.status === 'running' ? tab.ptyId : null;
	const { data } = useQuery({
		queryKey: ['terminal', 'front', running],
		queryFn: () => ptyForeground(running as string),
		enabled: running !== null,
		refetchInterval: 5_000,
		retry: false,
	});
	return running !== null && isUnreadable(data ? agentCliOf(data) : tab?.spec.wrap?.engine);
}

export const ANSWER_FIRST = 'Answer its request first';

/** Home's words: what comes next, or — with nothing going on — the whole question. */
function homePlaceholder(target: CompanionTarget, roster: Pick<SeatRoster, 'seats'>, big: boolean) {
	if (big) return 'What should happen next?';
	const seat =
		target.kind === 'seat' ? roster.seats.find((s) => s.id === target.seat_id) : undefined;
	return seat ? `Next instruction for ${atName(seat.name)}` : 'Next instruction';
}

export function DispatchBar({
	roster,
	look = 'companion',
}: {
	roster: SeatRoster;
	/** `home-start` is the taller box Home leads with when nothing is going on. */
	look?: 'companion' | 'home' | 'home-start';
}) {
	const target = useShellStore((s) => s.companion.activeTarget);
	// Subscribed so a newly-chosen default engine re-enables the input.
	useShellStore((s) => s.defaultEngineId);
	// A seat target reads the roster cache (G-SEATS §9.4): subscribe to it so
	// a roster that loads or refetches re-resolves the target (and re-enables
	// an input disabled while the seat wasn't in it yet).
	const activeProjectId = useShellStore((s) => s.activeProject.id);
	useSeats(activeProjectId ?? null, { enabled: target.kind === 'seat' });
	const draft = useCompanionStore((s) => s.draft);
	const setDraft = useCompanionStore((s) => s.setDraft);
	const focusPending = useCompanionStore((s) => s.focusPending);
	const consumeFocus = useCompanionStore((s) => s.consumeFocus);
	const home = look !== 'companion';
	const inputRef = useRef<HTMLInputElement | null>(null);
	const rootRef = useRef<HTMLDivElement | null>(null);
	const [busy, setBusy] = useState(false);
	/** From the first moment; `busy` shows only once it takes a while. */
	const sending = useRef(false);
	const [error, setError] = useState<string | null>(null);

	const asking = useAskingTerminal(target, roster);
	const cantTell = useCantTell(target, roster);
	const sel = useCompanionStore((s) => s.railSelection);
	// Looking at one session while writing to another is allowed, and said.
	const other = sel && !sameTarget(targetFor(sel), target) ? sel : null;
	const resolved = resolveTarget(target);
	const disabledReason = resolved.kind === 'none' ? resolved.disabledReason : undefined;

	// ⌘2 / ⌘J-expand / "Hand to Chi" / `ikenga:companion-focus` → focus here.
	useEffect(() => {
		if (!focusPending) return;
		consumeFocus();
		const el = inputRef.current;
		if (!el) return;
		if (el.disabled) {
			// Nothing resolves (no engine): a disabled input cannot take focus, so
			// land on the target chip — the control that can fix it.
			rootRef.current?.querySelector<HTMLElement>('[aria-haspopup="menu"]')?.focus();
			return;
		}
		el.focus();
		const end = el.value.length;
		el.setSelectionRange?.(end, end);
	}, [focusPending, consumeFocus]);

	async function dispatch(mode: 'target' | 'new' | 'persistent') {
		const text = draft.trim();
		if (!text || sending.current) return;
		const engineId = targetEngineId(target);
		const effective: CompanionTarget =
			mode === 'target'
				? target
				: mode === 'new'
					? { kind: 'new', engine_id: engineId }
					: { kind: 'persistent', engine_id: engineId };
		if (mode === 'target' && asking) {
			setError(ANSWER_FIRST);
			return;
		}
		const r = resolveTarget(effective);
		if (r.kind === 'none') {
			setError(r.disabledReason ?? 'Nothing to send to');
			return;
		}
		setError(null);
		sending.current = true;
		const timer = setTimeout(() => setBusy(true), LOADING_DELAY_MS);
		try {
			// Fire-and-forget by contract: awaited only to know the host took it.
			await r.send(text, currentDispatchContext());
			const key = targetKey(effective);
			recall.set(key, [...(recall.get(key) ?? []), text].slice(-20));
			// What was typed meanwhile stays.
			if (useCompanionStore.getState().draft.trim() === text) setDraft('');
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			clearTimeout(timer);
			sending.current = false;
			setBusy(false);
		}
	}

	function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
		// The three dispatch keys are hosted registry commands (G-ACTIONS §4.6,
		// A-2): `companion.send` / `new-run` / `persistent-run`, `when:
		// dispatchFocus`. Their keys come from the effective keymap (so a
		// rebind in `keybindings.json` changes what sends), and this input —
		// their owner — fires them; the frame dispatcher never does, and
		// leaves a keystroke they claim alone.
		const hosted = resolveHostedKeypress(e.nativeEvent, 'dispatch');
		const mode = hosted ? DISPATCH_MODE[hosted.command] : undefined;
		if (mode) {
			e.preventDefault();
			void dispatch(mode);
			return;
		}
		// ⌥↑ / ⌥↓ cycle the target (the Companion's handler), never recall.
		if (e.key === 'ArrowUp' && !draft && !e.altKey) {
			const stack = recall.get(targetKey(target));
			const prev = stack?.[stack.length - 1];
			if (prev) {
				e.preventDefault();
				setDraft(prev);
			}
			return;
		}
		if (e.key === 'Escape') {
			// Blur, never clear (spec §3.10 #63).
			e.preventDefault();
			inputRef.current?.blur();
		}
	}

	const sendHint = labelFor('companion.send');
	const newRunHint = labelFor('companion.new-run');
	const persistentHint = labelFor('companion.persistent-run');
	// DEC-67: ⌘2 again from this input opens the seat board — shown once
	// WP-68's `chi.board` entry exists.
	const boardHint = findEntry('chi.board') ? labelFor('chi.board') : '';

	const input = (
		<input
			ref={inputRef}
			type="text"
			value={draft}
			onChange={(e) => setDraft(e.target.value)}
			onKeyDown={onKeyDown}
			disabled={Boolean(disabledReason)}
			title={disabledReason}
			placeholder={
				asking
					? ANSWER_FIRST
					: home
						? homePlaceholder(target, roster, look === 'home-start')
						: placeholderFor(target, roster)
			}
			aria-label="Dispatch an instruction"
			data-companion-dispatch=""
			{...focusMarkerProps('dispatch')}
			className={cn(
				'min-w-0 flex-1 bg-transparent outline-none placeholder:text-[var(--fg-muted)] disabled:cursor-not-allowed',
				look === 'companion' ? 'text-[13px]' : look === 'home' ? 'h-8 text-sm' : 'h-9 text-base'
			)}
			style={{ color: 'var(--fg)' }}
		/>
	);

	if (home) {
		const starts = target.kind !== 'seat' && target.kind !== 'session';
		const send = (
			<button
				type="button"
				onClick={() => void dispatch('target')}
				disabled={!draft.trim() || Boolean(disabledReason) || busy || asking !== null}
				title={
					disabledReason ??
					(draft.trim() ? `${sendHintFor(target, roster)} (${sendHint})` : undefined)
				}
				className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[var(--radius-sm)] border border-transparent bg-[var(--primary)] px-3 text-[13px] font-medium text-[var(--primary-fg)] outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-sunken)] disabled:border-[var(--border)] disabled:bg-transparent disabled:text-[var(--fg-muted)]"
			>
				<SendHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
				{starts ? 'Start' : 'Send'}
			</button>
		);
		const mark = (
			<Asterisk aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--fg-muted)]" />
		);
		return (
			<div ref={rootRef} data-home-dispatch="">
				<div
					className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--bg-sunken)] focus-within:border-[var(--edge)]"
					aria-busy={busy || undefined}
				>
					{look === 'home-start' ? (
						<div className="flex flex-col gap-3 p-4">
							<div className="flex items-center gap-3">
								{mark}
								{input}
							</div>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<TargetPicker roster={roster} look="home" />
								{send}
							</div>
						</div>
					) : (
						<div className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 pl-4 pr-2.5">
							{mark}
							<div className="flex min-w-[12rem] flex-1">{input}</div>
							<TargetPicker roster={roster} look="home" />
							{send}
						</div>
					)}
				</div>
				{error ? (
					<p role="alert" className="pt-1.5 text-xs text-[var(--danger-text)]">
						{notSent(error)}
					</p>
				) : asking ? (
					<AnswerFirst terminalId={asking} />
				) : disabledReason ? (
					<p className="pt-1.5 text-xs text-muted-foreground">{disabledReason}</p>
				) : cantTell ? (
					<p className="pt-1.5 text-xs text-muted-foreground">{CANT_TELL}</p>
				) : (
					draft.trim() && (
						<p className="pt-1.5 text-xs text-muted-foreground" data-send-hint="">
							<kbd className="font-mono">{sendHint}</kbd> {sendHintFor(target, roster)}
						</p>
					)
				)}
			</div>
		);
	}

	return (
		<div ref={rootRef} className="shrink-0 border-t border-border px-4 pb-3 pt-2">
			<div className="-ml-1.5 mb-1 flex min-w-0 flex-wrap items-center gap-x-2">
				<TargetPicker roster={roster} />
				{other && (
					<button
						type="button"
						onClick={() => applyTarget(targetFor(other))}
						className={cn(QUIET_LINK, 'ml-1.5')}
					>
						Send to{' '}
						{other.kind === 'seat'
							? atName(roster.seats.find((s) => s.id === other.seat_id)?.name ?? 'it')
							: sessionName(other.session_id)}{' '}
						instead
					</button>
				)}
			</div>
			<div
				className="flex h-10 items-center gap-2 rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-sunken)] pl-3 pr-1.5 focus-within:border-[var(--primary)]"
				aria-busy={busy || undefined}
			>
				{input}
				<button
					type="button"
					onClick={() => void dispatch('target')}
					disabled={!draft.trim() || Boolean(disabledReason) || busy || asking !== null}
					title={
						disabledReason ??
						(asking
							? ANSWER_FIRST
							: draft.trim()
								? `Send (${sendHint})`
								: 'Type an instruction to send')
					}
					aria-label="Send"
					className="grid size-7 shrink-0 place-items-center rounded-[var(--radius-sm)] bg-[var(--primary)] text-[var(--primary-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:bg-transparent disabled:text-[var(--fg-muted)]"
				>
					<SendHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
				</button>
			</div>
			{asking && !error && <AnswerFirst terminalId={asking} />}
			{cantTell && !asking && !error && (
				<p className="pt-1.5 text-xs text-muted-foreground">{CANT_TELL}</p>
			)}
			{error && (
				<p role="alert" className="pt-1.5 text-xs text-[var(--danger-text)]">
					{notSent(error)}
				</p>
			)}
			<div className="mt-1.5 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
				<span data-send-hint="">
					<kbd className="font-mono">{sendHint}</kbd> {sendHintFor(target, roster)}
				</span>
				<span>
					<kbd className="font-mono">{newRunHint}</kbd> new run
				</span>
				<span>
					<kbd className="font-mono">{persistentHint}</kbd> persistent run
				</span>
				<span>
					<kbd className="font-mono">⌥↑↓</kbd> target
				</span>
				{boardHint && (
					<span>
						<kbd className="font-mono">{boardHint}</kbd> again · all seats
					</span>
				)}
			</div>
		</div>
	);
}

const QUIET_LINK =
	'rounded-[var(--radius-xs)] text-xs text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** Why nothing is sent, and the way to it. The draft stays. */
function AnswerFirst({ terminalId }: { terminalId: string }) {
	return (
		<p className="pt-1.5 text-xs text-muted-foreground">
			It is asking for permission in its terminal.{' '}
			<button type="button" onClick={() => openSessionInPane(terminalId)} className={QUIET_LINK}>
				Answer in terminal
			</button>
		</p>
	);
}
