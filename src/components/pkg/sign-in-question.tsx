// What stands where a package's web page will be, until the person has said
// whether to stay signed in to it. The page isn't made before that.

import { useState } from 'react';
import { create } from 'zustand';
import { Button } from '@/components/ui/button';
import { personOnly } from '@/lib/person-only';
import {
	type PkgWebviewWait,
	pkgWebviewSignInAnswer,
	pkgWebviewSignInStartOver,
} from '@/lib/tauri-cmd';

/** How often each package's question was answered, in any pane. */
const useAnswers = create<Record<string, number>>(() => ({}));
const EVERY = '*';

/** Changes when a page of `pkgId` that waits should try again. */
export const useSignInAnswers = (pkgId: string) =>
	useAnswers((s) => (s[pkgId] ?? 0) + (s[EVERY] ?? 0));

/** Each pane that waits for it tries again; every package's without `pkgId`. */
export const signInAnswered = (pkgId: string = EVERY) =>
	useAnswers.setState((s) => ({ [pkgId]: (s[pkgId] ?? 0) + 1 }));

export const START_OVER = 'Set the choices again';
export const START_OVER_MEANS =
	'If you set them again, every page stays signed in until you choose otherwise. The old file is kept.';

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
	const run = async (go: () => Promise<void>) => {
		setBusy(true);
		setFailed(null);
		try {
			await go();
		} catch (e) {
			setFailed(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};
	const answer = (stay: boolean) =>
		run(async () => {
			await pkgWebviewSignInAnswer(pkgId, stay);
			signInAnswered(pkgId);
		});
	const startOver = () =>
		run(async () => {
			await pkgWebviewSignInStartOver();
			signInAnswered();
		});
	const ask = waits.kind === 'ask';
	const [title, text] =
		waits.kind === 'ask'
			? ['Stay signed in to this page?', 'You chose to be asked each time Ikenga starts.']
			: waits.kind === 'not-signed-out'
				? [
						'You couldn’t be signed out of this page',
						`You chose to be signed out when Ikenga closes, so it wasn’t opened.`,
					]
				: [
						'Your sign-in choices couldn’t be read',
						`You may have chosen to be signed out of this page, so it wasn’t opened. ${START_OVER_MEANS}`,
					];
	return (
		<section
			aria-label="Sign-in for this page"
			data-state={`sign-in-${waits.kind}`}
			className="flex max-w-md flex-col items-start gap-3 p-5 text-[13px] text-foreground"
		>
			<div className="flex flex-col gap-1">
				<h3 className="m-0 font-semibold">{title}</h3>
				<p className="m-0 text-muted-foreground [overflow-wrap:anywhere]">{text}</p>
				{waits.kind !== 'ask' && (
					<p className="m-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">{waits.why}</p>
				)}
			</div>
			<div className="flex flex-wrap gap-2">
				{!ask && (
					<Button size="sm" disabled={busy} onClick={onAgain}>
						Try again
					</Button>
				)}
				{waits.kind === 'unreadable' && (
					<Button
						{...personOnly}
						size="sm"
						variant="outline"
						disabled={busy}
						onClick={() => void startOver()}
					>
						{START_OVER}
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
