// The answer to "may it spend past its limit?": more for this month, by an
// amount that can be changed, or stay stopped. The same on the Spending page,
// under Needs you, on Home and on the phone.
//
// Only a person can press these (`personOnly`), and there is no one-key answer.

import { type ReactNode, useId, useRef, useState } from 'react';

import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import { parseAccessError } from '@/lib/access/client';
import { personOnly } from '@/lib/person-only';
import { amount, NOT_AN_AMOUNT, readAmount, suggestedExtra } from '@/lib/spending';
import { type SpendDecision, spendingAnswer } from '@/lib/tauri-cmd';

export function SpendAnswer({
	requestId,
	limitUsd,
	about,
	touch,
	onAnswered,
	children,
}: {
	requestId: string;
	/** For the amount offered first. */
	limitUsd: number | null;
	/** Who asks, for a screen reader: several of these can be on one page. */
	about: string;
	/** Buttons sized for a finger. */
	touch?: boolean;
	onAnswered?: () => void;
	/** After the two answers: a way to the whole page. */
	children?: ReactNode;
}) {
	const id = useId();
	const root = useRef<HTMLFormElement>(null);
	const [text, setText] = useState(() => String(suggestedExtra(limitUsd ?? 0)));
	const [state, setState] = useState<{ at: 'open' | 'sending' | 'done'; words: string | null }>({
		at: 'open',
		words: null,
	});
	const usd = readAmount(text);

	async function answer(decision: SpendDecision, sending: string, done: string) {
		if (state.at !== 'open') return;
		// The pressed button is about to be replaced by words: hold the place.
		root.current?.parentElement?.closest<HTMLElement>('[tabindex]')?.focus({ preventScroll: true });
		setState({ at: 'sending', words: sending });
		try {
			await spendingAnswer(requestId, decision);
			setState({ at: 'done', words: done });
			onAnswered?.();
		} catch (e) {
			// Stays, with the reason: it may have been answered elsewhere.
			setState({ at: 'open', words: `Not done: ${parseAccessError(e).message}` });
		}
	}

	if (state.at !== 'open') {
		return (
			<p role="status" className="m-0 flex h-8 items-center text-[13px] text-muted-foreground">
				{state.words}
			</p>
		);
	}
	return (
		<form
			ref={root}
			aria-label={`Answer for ${about}`}
			className="flex flex-col gap-2"
			onSubmit={(e) => e.preventDefault()}
		>
			<label htmlFor={id} className="flex flex-wrap items-center gap-2 text-[13px] text-foreground">
				<span className="text-muted-foreground">More this month, in dollars</span>
				<input
					id={id}
					inputMode="decimal"
					autoComplete="off"
					value={text}
					onChange={(e) => setText(e.target.value)}
					// Enter in the box never answers: only the button does.
					onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
					aria-invalid={usd === null || undefined}
					aria-describedby={usd === null ? `${id}-why` : undefined}
					className={cn(
						'w-24 rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-sunken)] px-2.5 tabular-nums text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring',
						touch ? 'h-11 text-base' : 'h-8 text-[13px]'
					)}
				/>
			</label>
			{usd === null && (
				<p id={`${id}-why`} role="alert" className="m-0 text-xs text-[var(--danger-text)]">
					{NOT_AN_AMOUNT}
				</p>
			)}
			{state.words && (
				<p
					role="alert"
					className="m-0 text-xs text-[var(--danger-text)] [overflow-wrap:anywhere]"
				>
					{state.words}
				</p>
			)}
			<div
				className={cn(
					'flex flex-wrap items-center gap-2',
					touch && '[&>button]:h-11 [&>button]:text-[15px]'
				)}
			>
				<PanelButton
					{...personOnly}
					kind="primary"
					data-spend-answer="allow"
					aria-disabled={usd === null || undefined}
					onClick={() =>
						usd !== null &&
						void answer(
							{ kind: 'allow', extra_usd: usd },
							'Allowing…',
							`Allowed ${amount(usd)} more this month`
						)
					}
				>
					{usd === null ? 'Allow more this month' : `Allow ${amount(usd)} more this month`}
				</PanelButton>
				<PanelButton
					{...personOnly}
					kind="outline"
					data-spend-answer="stay"
					onClick={() => void answer({ kind: 'stay' }, 'Saving…', 'It stays stopped')}
				>
					Keep it stopped
				</PanelButton>
				{children}
			</div>
		</form>
	);
}
