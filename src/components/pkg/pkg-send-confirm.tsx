// The host's confirmation for `host.sendToActiveSession` — a package asking to
// type a prompt into the person's running agent. Nothing is typed without this
// dialog: the package cannot submit to a terminal on its own.
//
// It shows the whole prompt as plain, scrollable text (never markup), lets the
// person pick which running Claude agent receives it (defaulting to the one in
// front), and otherwise offers Copy. Singleton with a post-answer cooldown and
// the package's name in the title, so a package can't stack dialogs or re-pop
// one; Cancel is focused so a stray Enter sends nothing. The Copy button writes
// the clipboard itself, inside the click, so the write stays in a user gesture.

import { useRef, useState } from 'react';
import { create } from 'zustand';
import { Button } from '@/components/ui/button';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import { cooldownRemaining, recordAllow, recordCancel } from './confirm-cooldown';
import type { AgentTarget } from './send-to-agent';

export interface PkgSendRequest {
	/** Package id — the cooldown key, so one package's nagging never blocks another. */
	pkgId: string;
	pkgName: string;
	prompt: string;
	/** Running Claude agents the prompt could go to, preferred first. */
	targets: AgentTarget[];
	/** A non-Claude agent in front that cannot receive a prompt yet, if any. */
	blockedAgent: string | null;
	/** Whether Send may be offered: the host can type this prompt safely (a
	 *  running agent, a single line, and a surface where typing is wired). When
	 *  false the dialog offers only Copy. The handler decides this. */
	canSend: boolean;
}

export type SendDecision =
	| { action: 'send'; target: AgentTarget }
	| { action: 'copy' }
	| { action: 'cancel' };

interface Pending extends PkgSendRequest {
	seq: number;
	resolve: (d: SendDecision) => void;
}

interface SendConfirmState {
	pending: Pending | null;
}

let seq = 0;
const useSendConfirm = create<SendConfirmState>(() => ({ pending: null }));

/**
 * Ask whether to send `request.prompt` to a running agent. Resolves `send`
 * (with the chosen target), `copy`, or `cancel`. Resolves `cancel` at once if a
 * dialog is already open or this package is inside its cooldown (longer after a
 * Cancel; see `confirm-cooldown`).
 */
export function confirmPkgSend(request: PkgSendRequest): Promise<SendDecision> {
	const { pending } = useSendConfirm.getState();
	if (pending) return Promise.resolve({ action: 'cancel' });
	if (cooldownRemaining(request.pkgId) > 0) return Promise.resolve({ action: 'cancel' });
	return new Promise<SendDecision>((resolve) => {
		useSendConfirm.setState({ pending: { ...request, seq: ++seq, resolve } });
	});
}

function settle(decision: SendDecision): void {
	const { pending } = useSendConfirm.getState();
	if (!pending) return;
	pending.resolve(decision);
	if (decision.action === 'cancel') recordCancel(pending.pkgId);
	else recordAllow(pending.pkgId);
	useSendConfirm.setState({ pending: null });
}

export function PkgSendConfirmHost() {
	const pending = useSendConfirm((s) => s.pending);
	const cancelRef = useRef<HTMLButtonElement>(null);
	// Chosen target, re-defaulted to the first (preferred) each time a new
	// request opens — keyed by seq.
	const [chosenId, setChosenId] = useState<string | null>(null);
	const [seenSeq, setSeenSeq] = useState<number>(-1);
	if (pending && pending.seq !== seenSeq) {
		setSeenSeq(pending.seq);
		setChosenId(pending.targets[0]?.sessionId ?? null);
	}

	const open = pending !== null;
	const targets = pending?.targets ?? [];
	const hasTarget = targets.length > 0;
	// Send is offered only when the handler says the host can type this prompt
	// safely; otherwise the person copies.
	const canSend = hasTarget && (pending?.canSend ?? false);
	const chosen = targets.find((t) => t.sessionId === chosenId) ?? targets[0] ?? null;

	async function copyPrompt() {
		try {
			await navigator.clipboard?.writeText(pending?.prompt ?? '');
		} catch {
			// The caller surfaces a message; the decision is still "copy".
		}
		settle({ action: 'copy' });
	}

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next) settle({ action: 'cancel' });
			}}
		>
			<DialogContent
				className="max-w-lg"
				onOpenAutoFocus={(e) => {
					e.preventDefault();
					cancelRef.current?.focus();
				}}
			>
				<DialogHeader>
					<DialogTitle>Send this prompt from “{pending?.pkgName ?? 'a package'}”?</DialogTitle>
					<DialogDescription>
						{canSend
							? 'It will be typed into the agent you choose, as if you had pasted it.'
							: hasTarget
								? 'This can’t be typed straight into the agent here — you can copy it instead.'
								: pending?.blockedAgent
									? `Ikenga can’t tell when ${pending.blockedAgent} is ready for a prompt — you can copy it instead.`
									: 'No agent is running to receive this — you can copy it instead.'}
					</DialogDescription>
				</DialogHeader>
				{pending && (
					<div className="space-y-3">
						{/* The whole prompt, plain text, wrapped and scrollable; never markup. */}
						<div className="max-h-56 overflow-auto rounded-md border bg-muted/40 p-2 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">
							{pending.prompt}
						</div>
						{canSend && (
							<label className="flex items-center gap-2 text-sm">
								<span className="text-muted-foreground">Send to</span>
								<select
									className="flex-1 rounded-md border bg-background px-2 py-1 text-sm"
									value={chosen?.sessionId ?? ''}
									onChange={(e) => setChosenId(e.target.value)}
								>
									{targets.map((t) => (
										<option key={t.sessionId} value={t.sessionId}>
											{t.title} · {t.foreground}
										</option>
									))}
								</select>
							</label>
						)}
					</div>
				)}
				<DialogFooter>
					<Button ref={cancelRef} variant="outline" onClick={() => settle({ action: 'cancel' })}>
						Cancel
					</Button>
					<Button variant="secondary" onClick={copyPrompt}>
						Copy
					</Button>
					{canSend && (
						<Button
							variant="default"
							onClick={() =>
								chosen ? settle({ action: 'send', target: chosen }) : settle({ action: 'cancel' })
							}
						>
							Send
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
