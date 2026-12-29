// Where a key is pasted, once. It is taken out of the paste itself, so it never
// stands in the page: it is held in a ref that only the form around this reads,
// tested, and dropped when it was saved or the form goes away.

import { type RefObject, useEffect, useId, useRef, useState } from 'react';

import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import { KEY_REFUSED, readPasted, refusal } from '@/lib/ai-accounts';
import { type AiKeyRefusal, aiKeyTest } from '@/lib/tauri-cmd';
import { FIELD, FIELD_ERROR, HINT, LABEL } from '@/shell/people/parts';
import { State } from '@/shell/settings/section';

import { WrongToken } from './wrong-token';

type Now =
	| { is: 'empty' }
	| { is: 'testing' }
	| { is: 'works'; last4: string }
	| { is: 'wrong'; reason: AiKeyRefusal }
	/** The test gave no answer. The key is still held, to try again. */
	| { is: 'unknown'; why: string };

/** More at once than a key press gives: a paste from a phone's keyboard, or
 *  dropped text. */
const PASTED = 8;

export function KeyField({
	held,
	disabled,
	onWorks,
	onSignIn,
}: {
	held: RefObject<string | null>;
	disabled: boolean;
	/** A tested key is held, or none is any more. */
	onWorks: (works: boolean) => void;
	onSignIn: () => void;
}) {
	const id = useId();
	const input = useRef<HTMLInputElement>(null);
	const other = useRef<HTMLButtonElement>(null);
	const length = useRef(0);
	/** The newest test: an older one's answer is dropped. */
	const turn = useRef(0);
	const [now, setNow] = useState<Now>({ is: 'empty' });

	useEffect(
		() => () => {
			turn.current++;
			held.current = null;
		},
		[held]
	);

	const drop = () => {
		turn.current++;
		held.current = null;
		length.current = 0;
		if (input.current) input.current.value = '';
		onWorks(false);
	};

	async function test(key: string) {
		held.current = key;
		const mine = ++turn.current;
		onWorks(false);
		setNow({ is: 'testing' });
		let next: Now;
		try {
			const said = await aiKeyTest(key);
			next = said.ok
				? { is: 'works', last4: said.last4 }
				: said.reason === 'unreachable'
					? { is: 'unknown', why: KEY_REFUSED.unreachable }
					: { is: 'wrong', reason: said.reason };
		} catch (e) {
			next = { is: 'unknown', why: `Couldn’t test it. ${refusal(e).message}` };
		}
		if (mine !== turn.current) return;
		if (next.is === 'wrong') held.current = null;
		setNow(next);
		if (next.is === 'works') {
			onWorks(true);
			requestAnimationFrame(() => other.current?.focus());
		}
	}

	function take(text: string) {
		drop();
		if (!text.trim()) return;
		const pasted = readPasted(text);
		if ('wrong' in pasted) setNow({ is: 'wrong', reason: pasted.wrong });
		else void test(pasted.key);
	}

	const again = () => {
		drop();
		setNow({ is: 'empty' });
		requestAnimationFrame(() => input.current?.focus());
	};

	if (now.is === 'works' || now.is === 'testing' || now.is === 'unknown') {
		return (
			<fieldset className="m-0 min-w-0 border-0 p-0">
				<legend className={cn(LABEL, 'mb-1.5 p-0')}>Key from the Claude Console</legend>
				<div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-sunken)] px-3 py-2">
					<div role="status" className="min-w-0 flex-1 basis-52 text-[13px] text-foreground">
						{now.is === 'testing' && 'Testing it with Anthropic. This costs nothing…'}
						{now.is === 'works' && (
							<>
								<State tone="live">Tested just now, and it works</State>
								<span className="block pt-0.5 text-xs text-muted-foreground">
									Ends in <span className="font-mono text-foreground">{now.last4}</span>. The key
									itself won’t be shown again.
								</span>
							</>
						)}
						{now.is === 'unknown' && now.why}
					</div>
					{now.is === 'unknown' && (
						<PanelButton
							kind="outline"
							disabled={disabled}
							onClick={() => held.current && void test(held.current)}
						>
							Try again
						</PanelButton>
					)}
					<PanelButton ref={other} kind="quiet" disabled={disabled} onClick={again}>
						{now.is === 'testing' ? 'Cancel the test' : 'Use another key'}
					</PanelButton>
				</div>
			</fieldset>
		);
	}
	const wrong = now.is === 'wrong' ? now.reason : null;
	return (
		<div className="flex flex-col gap-1.5">
			<label htmlFor={`${id}-key`} className={LABEL}>
				Key from the Claude Console
			</label>
			<input
				ref={input}
				id={`${id}-key`}
				type="password"
				autoComplete="off"
				autoCapitalize="off"
				spellCheck={false}
				data-1p-ignore=""
				data-lpignore="true"
				disabled={disabled}
				placeholder="Paste it here"
				aria-invalid={wrong !== null || undefined}
				aria-describedby={`${id}-about`}
				onPaste={(e) => {
					e.preventDefault();
					take(e.clipboardData.getData('text'));
				}}
				onChange={(e) => {
					const { value } = e.target;
					const grew = value.length - length.current;
					length.current = value.length;
					if (grew > PASTED) take(value);
				}}
				onKeyDown={(e) => {
					if (e.key !== 'Enter' || e.nativeEvent.isComposing || !e.currentTarget.value) return;
					e.preventDefault();
					take(e.currentTarget.value);
				}}
				onBlur={(e) => e.currentTarget.value && take(e.currentTarget.value)}
				className={FIELD}
			/>
			<div id={`${id}-about`}>
				{wrong && wrong !== 'subscription_token' ? (
					<p role="alert" className={FIELD_ERROR}>
						{KEY_REFUSED[wrong]}
					</p>
				) : (
					!wrong && <p className={HINT}>It’s tested as soon as you paste it. That costs nothing.</p>
				)}
			</div>
			{wrong === 'subscription_token' && <WrongToken onSignIn={onSignIn} />}
		</div>
	);
}
