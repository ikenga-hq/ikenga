// A dialog that changes one thing about access: what is asked for, and one
// button only a person can press.

import { type ReactNode, useState } from 'react';

import { Dialog, DialogContent } from '@/components/ui/dialog';
import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import { refusal } from '@/lib/ai-accounts';
import { personOnly } from '@/lib/person-only';

import { DIALOG, DIALOG_BODY, DialogFoot, DialogHead, FIELD_ERROR } from './parts';

/** One change at a time: what is asked for, and its button. */
export function useChange<T>(
	onDone: (data: T, said: string) => void,
	failed: string,
	why: (e: unknown) => string = (e) => refusal(e).message
) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const run = async (change: () => Promise<T>, said: string) => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			onDone(await change(), said);
		} catch (e) {
			setError(`${failed} ${why(e)}`);
			setBusy(false);
		}
	};
	return { busy, error, run };
}

export function Sheet({
	state,
	title,
	about,
	act,
	acting,
	busy,
	error,
	ready = true,
	onClose,
	onSubmit,
	children,
}: {
	state: string;
	title: string;
	about: string;
	act: string;
	acting: string;
	busy: boolean;
	error: string | null;
	ready?: boolean;
	onClose: () => void;
	onSubmit: () => void;
	children: ReactNode;
}) {
	return (
		<Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
			<DialogContent data-state={state} className={DIALOG}>
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						onSubmit();
					}}
				>
					<DialogHead title={title}>{about}</DialogHead>
					<div className={DIALOG_BODY}>
						{children}
						{error && (
							<p role="alert" className={FIELD_ERROR}>
								{error}
							</p>
						)}
					</div>
					<DialogFoot>
						<PanelButton kind="outline" disabled={busy} onClick={onClose}>
							Cancel
						</PanelButton>
						<PanelButton {...personOnly} type="submit" kind="primary" disabled={busy || !ready}>
							{busy ? acting : act}
						</PanelButton>
					</DialogFoot>
				</form>
			</DialogContent>
		</Dialog>
	);
}

export const swap = (list: string[], id: string) =>
	list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

/** One of several that can be ticked. */
export function Tick({
	label,
	of,
	inner,
	checked,
	onChange,
}: {
	label: string;
	/** Whose agent it is, for a screen reader. */
	of?: string;
	inner?: boolean;
	checked: boolean;
	onChange: () => void;
}) {
	return (
		<label
			className={cn(
				'flex min-h-8 cursor-pointer items-center gap-2.5 px-3 text-[13px] text-foreground has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-ring has-[:focus-visible]:outline-solid',
				inner && 'pl-9'
			)}
		>
			<input
				type="checkbox"
				aria-label={of && `${label}, ${of}’s agent`}
				checked={checked}
				onChange={onChange}
				className="h-4 w-4 shrink-0 accent-[var(--fg)] outline-none"
			/>
			<span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
		</label>
	);
}
