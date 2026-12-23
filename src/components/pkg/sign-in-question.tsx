// What stands where a package's web page will be, until the person has said
// whether to stay signed in to it. The page isn't made before that.

import { useState } from 'react';
import { create } from 'zustand';
import { Button } from '@/components/ui/button';
import { personOnly } from '@/lib/person-only';
import { type PkgWebviewWait, pkgWebviewSignInAnswer } from '@/lib/tauri-cmd';

/** How often each package's question was answered, in any pane. */
export const useSignInAnswers = create<Record<string, number>>(() => ({}));

/** Each pane that waits for it tries again. */
export const signInAnswered = (pkgId: string) =>
	useSignInAnswers.setState((s) => ({ [pkgId]: (s[pkgId] ?? 0) + 1 }));

export function SignInQuestion({
	pkgId,
	waits,
	onAgain,
}: {
	pkgId: string;
	waits: PkgWebviewWait;
	onAgain: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<string | null>(null);
	const answer = async (stay: boolean) => {
		setBusy(true);
		setFailed(null);
		try {
			await pkgWebviewSignInAnswer(pkgId, stay);
			signInAnswered(pkgId);
		} catch (e) {
			setFailed(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};
	const ask = waits.kind === 'ask';
	return (
		<section
			aria-label="Sign-in for this page"
			data-state={`sign-in-${waits.kind}`}
			className="flex max-w-md flex-col items-start gap-3 p-5 text-[13px] text-foreground"
		>
			<div className="flex flex-col gap-1">
				<h3 className="m-0 font-semibold">
					{ask ? 'Stay signed in to this page?' : 'You couldn’t be signed out of this page'}
				</h3>
				<p className="m-0 text-muted-foreground [overflow-wrap:anywhere]">
					{ask
						? 'You chose to be asked each time Ikenga starts.'
						: `You chose to be signed out when Ikenga closes, so it wasn’t opened. ${waits.why}`}
				</p>
			</div>
			<div className="flex flex-wrap gap-2">
				{!ask && (
					<Button size="sm" disabled={busy} onClick={onAgain}>
						Try again
					</Button>
				)}
				<Button
					{...personOnly}
					size="sm"
					variant={ask ? 'default' : 'outline'}
					disabled={busy}
					onClick={() => void answer(true)}
				>
					{ask ? 'Stay signed in' : 'Open it as it is'}
				</Button>
				{ask && (
					<Button
						{...personOnly}
						size="sm"
						variant="outline"
						disabled={busy}
						onClick={() => void answer(false)}
					>
						Sign out
					</Button>
				)}
			</div>
			{failed && (
				<p role="alert" className="m-0 text-[var(--danger-text)] [overflow-wrap:anywhere]">
					That didn’t work: {failed}
				</p>
			)}
		</section>
	);
}
