// One limit, and changing it in place: the usual one, an amount of its own, or
// none.

import { type ReactNode, useId, useRef, useState } from 'react';

import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import { parseAccessError } from '@/lib/access/client';
import { personOnly } from '@/lib/person-only';
import { amount, NOT_AN_AMOUNT, readAmount, spent } from '@/lib/spending';
import { type SpendLimit, spendingSetLimit } from '@/lib/tauri-cmd';
import { FIELD, FIELD_ERROR, HINT } from '@/shell/people/parts';
import { Choice } from '@/shell/settings/section';

type Kind = SpendLimit['kind'];

export interface LimitOf {
	scope: 'person' | 'agent';
	/** `null`: the default for that scope. */
	subjectId: string | null;
	/** "Ada", "each agent": the end of "Limit for …". */
	name: string;
	limitUsd: number | null;
	source: 'default' | 'own' | null;
	/** What the default is now. Absent where there is none to choose. */
	defaultUsd?: number | null;
	/** Spent this month already, to say when a limit would stop it at once. */
	spentUsd?: number;
	/** Allowed on top of any limit this month. */
	extraUsd?: number;
}

function kindOf(of: LimitOf): Kind {
	if (of.source === 'own') return of.limitUsd === null ? 'none' : 'amount';
	if (of.defaultUsd !== undefined) return 'default';
	return of.limitUsd === null ? 'none' : 'amount';
}

/** `children` is the row; the button to change it comes with it, and the form
 *  opens under it. */
export function EditableLimit({
	of,
	onSaved,
	children,
}: {
	of: LimitOf;
	onSaved: () => Promise<void>;
	children: (button: ReactNode) => ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const [said, setSaid] = useState('');
	const button = useRef<HTMLButtonElement>(null);
	const formId = useId();
	const close = () => {
		setOpen(false);
		requestAnimationFrame(() => button.current?.focus());
	};
	return (
		<>
			{children(
				<PanelButton
					ref={button}
					kind="quiet"
					aria-expanded={open}
					aria-controls={open ? formId : undefined}
					aria-label={`Change the limit for ${of.name}`}
					onClick={() => {
						setSaid('');
						setOpen((o) => !o);
					}}
				>
					Change
				</PanelButton>
			)}
			<span role="status" className="sr-only">
				{said}
			</span>
			{open && (
				<LimitForm
					id={formId}
					of={of}
					onClose={close}
					onSaved={async (words) => {
						await onSaved();
						setSaid(words);
						close();
					}}
				/>
			)}
		</>
	);
}

function LimitForm({
	id,
	of,
	onClose,
	onSaved,
}: {
	id: string;
	of: LimitOf;
	onClose: () => void;
	onSaved: (words: string) => Promise<void>;
}) {
	const [kind, setKind] = useState<Kind>(() => kindOf(of));
	const [text, setText] = useState(() =>
		of.limitUsd === null ? '' : amount(of.limitUsd).slice(1)
	);
	const [tried, setTried] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const box = useRef<HTMLInputElement>(null);
	const usd = readAmount(text);
	const wrong = tried && kind === 'amount' && usd === null;

	const next = kind === 'amount' ? usd : kind === 'default' ? (of.defaultUsd ?? null) : null;
	const passed =
		next !== null && of.spentUsd !== undefined && of.spentUsd >= next + (of.extraUsd ?? 0);

	async function save() {
		if (busy) return;
		if (kind === 'amount' && usd === null) {
			setTried(true);
			box.current?.focus();
			return;
		}
		setBusy(true);
		setError(null);
		try {
			await spendingSetLimit(
				of.scope,
				of.subjectId,
				kind === 'amount' ? { kind, usd: usd! } : { kind }
			);
			await onSaved(
				next === null ? `No limit for ${of.name}` : `Limit for ${of.name}: ${amount(next)}`
			);
		} catch (e) {
			setError(`The limit wasn’t changed. ${parseAccessError(e).message}`);
			setBusy(false);
		}
	}

	return (
		<form
			id={id}
			aria-label={`Limit for ${of.name}`}
			className="flex flex-col items-start gap-3 border-t border-border-soft bg-[var(--bg-sunken)] px-4 py-3"
			onSubmit={(e) => {
				e.preventDefault();
				void save();
			}}
			onKeyDown={(e) => {
				if (e.key !== 'Escape') return;
				e.preventDefault();
				e.stopPropagation();
				onClose();
			}}
		>
			<Choice<Kind>
				label={`Limit for ${of.name}`}
				value={kind}
				disabled={busy}
				options={[
					...(of.defaultUsd === undefined
						? []
						: [
								{
									value: 'default' as const,
									label:
										of.defaultUsd === null
											? 'Default (no limit)'
											: `Default (${amount(of.defaultUsd)})`,
								},
							]),
					{
						value: 'amount' as const,
						label: of.defaultUsd === undefined ? 'An amount' : 'Own amount',
					},
					{ value: 'none' as const, label: 'No limit' },
				]}
				onChange={setKind}
			/>
			{kind === 'amount' && (
				<div className="flex flex-col gap-1">
					<label htmlFor={`${id}-usd`} className={HINT}>
						Dollars a month
					</label>
					<input
						ref={box}
						id={`${id}-usd`}
						inputMode="decimal"
						autoComplete="off"
						value={text}
						disabled={busy}
						onChange={(e) => setText(e.target.value)}
						aria-invalid={wrong || undefined}
						aria-describedby={wrong ? `${id}-why` : undefined}
						className={cn(FIELD, 'w-32 bg-[var(--bg-base)] tabular-nums')}
					/>
					{wrong && (
						<p id={`${id}-why`} role="alert" className={FIELD_ERROR}>
							{NOT_AN_AMOUNT}
						</p>
					)}
				</div>
			)}
			{passed && (
				<p role="status" className={HINT}>
					{spent(of.spentUsd!)} is spent already, so this limit is reached at once.
				</p>
			)}
			{error && (
				<p role="alert" className={FIELD_ERROR}>
					{error}
				</p>
			)}
			<div className="flex flex-wrap gap-2">
				<PanelButton {...personOnly} type="submit" kind="primary" disabled={busy}>
					{busy ? 'Saving…' : 'Save'}
				</PanelButton>
				<PanelButton kind="quiet" disabled={busy} onClick={onClose}>
					Cancel
				</PanelButton>
			</div>
		</form>
	);
}
