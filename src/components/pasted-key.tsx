// Where a key is pasted, once. It is taken out of the paste itself, so it never
// stands in the page: it is held in a ref that only the form around this reads,
// tested, and dropped when it was saved or the form goes away.

import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from 'react';

import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import { refusal } from '@/lib/ai-accounts';
import { FIELD, FIELD_ERROR, HINT, LABEL } from '@/shell/people/parts';
import { State } from '@/shell/settings/section';

/** What a test said. `unknown`: no answer, and the key is still held to try
 *  again. */
export type Tested<R> =
	| { is: 'works'; last4: string; whose?: string }
	| { is: 'wrong'; reason: R }
	| { is: 'unknown'; why: string };
type Now<R> = { is: 'empty' } | { is: 'testing' } | Tested<R>;

/** What is particular to one kind of key. */
export interface KeyKind<R> {
	label: string;
	hint: string;
	testing: string;
	/** What was pasted, or what is wrong with it: then it goes nowhere. */
	read: (text: string) => { key: string } | { wrong: R };
	test: (key: string) => Promise<Tested<R>>;
	/** Under the field. */
	wrong: (reason: R) => string | null;
	/** More to say than a line. */
	more?: (reason: R) => ReactNode;
}

/** More at once than a key press gives: a paste from a phone's keyboard, or
 *  dropped text. */
const PASTED = 8;

export function PastedKey<R>({
	kind,
	held,
	disabled,
	onWorks,
}: {
	kind: KeyKind<R>;
	held: RefObject<string | null>;
	disabled: boolean;
	/** A tested key is held, or none is any more. */
	onWorks: (works: boolean) => void;
}) {
	const id = useId();
	const input = useRef<HTMLInputElement>(null);
	const other = useRef<HTMLButtonElement>(null);
	const length = useRef(0);
	/** The newest test: an older one's answer is dropped. */
	const turn = useRef(0);
	const [now, setNow] = useState<Now<R>>({ is: 'empty' });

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
		let next: Now<R>;
		try {
			next = await kind.test(key);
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
		const pasted = kind.read(text);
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
				<legend className={cn(LABEL, 'mb-1.5 p-0')}>{kind.label}</legend>
				<div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-sunken)] px-3 py-2">
					<div role="status" className="min-w-0 flex-1 basis-52 text-[13px] text-foreground">
						{now.is === 'testing' && kind.testing}
						{now.is === 'works' && (
							<>
								<State tone="live">Tested just now, and it works</State>
								{now.whose && (
									<span className="block pt-0.5 text-foreground [overflow-wrap:anywhere]">
										{now.whose}
									</span>
								)}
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
	const wrong = now.is === 'wrong' ? now : null;
	const why = wrong && kind.wrong(wrong.reason);
	return (
		<div className="flex flex-col gap-1.5">
			<label htmlFor={`${id}-key`} className={LABEL}>
				{kind.label}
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
				{why ? (
					<p role="alert" className={FIELD_ERROR}>
						{why}
					</p>
				) : (
					!wrong && <p className={HINT}>{kind.hint}</p>
				)}
			</div>
			{wrong && kind.more?.(wrong.reason)}
		</div>
	);
}
