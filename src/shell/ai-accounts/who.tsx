// Who may use the shared key, and the usual monthly limits that go with it.

import { useId, useRef } from 'react';

import { cn } from '@/components/ui/utils';
import { everyoneNow, NEEDS_A_LIMIT } from '@/lib/ai-accounts';
import { amount, NOT_AN_AMOUNT, readAmount } from '@/lib/spending';
import {
	type AiAccounts,
	type SharedKeyUse,
	type SpendingOverview,
	spendingSetLimit,
} from '@/lib/tauri-cmd';
import { FIELD, FIELD_ERROR, HINT, LABEL, RadioCards } from '@/shell/people/parts';

type Names = Pick<AiAccounts, 'people' | 'agents'>;
type Defaults = SpendingOverview['defaults'];

export const NOBODY = 'Choose at least one person or agent.';
export const nobody = (use: SharedKeyUse) =>
	use.kind === 'chosen' && use.people.length + use.agents.length === 0;

const swap = (list: string[], id: string) =>
	list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

export function WhoFields({
	use,
	names,
	disabled,
	tried,
	onChange,
}: {
	use: SharedKeyUse;
	names: Names;
	disabled: boolean;
	/** Someone pressed the button: say what is missing. */
	tried: boolean;
	onChange: (use: SharedKeyUse) => void;
}) {
	const id = useId();
	const chosen = use.kind === 'chosen' ? use : null;
	const wrong = tried && nobody(use);
	/** Kept while "Everyone" is tried out. */
	const last = useRef<SharedKeyUse>({ kind: 'chosen', people: [], agents: [] });
	if (chosen) last.current = chosen;
	return (
		<div className="flex flex-col gap-3">
			<RadioCards
				legend="Who can use it"
				value={use.kind}
				disabled={disabled}
				options={[
					{
						id: 'everyone',
						label: 'Everyone',
						sub: everyoneNow(names.people.length),
					},
					{
						id: 'chosen',
						label: 'Only the people and agents I choose',
						sub: 'Everyone else goes on with their own sign-in',
					},
				]}
				onChange={(kind) => onChange(kind === 'everyone' ? { kind } : last.current)}
			/>
			{chosen && (
				<fieldset
					disabled={disabled}
					aria-describedby={wrong ? `${id}-about ${id}-why` : `${id}-about`}
					className="m-0 min-w-0 border-0 p-0"
				>
					<legend className={cn(LABEL, 'mb-1.5 p-0')}>People and agents</legend>
					<ul className="m-0 max-h-72 list-none divide-y divide-border-soft overflow-y-auto rounded-[var(--radius-md)] border border-[var(--edge)] p-0">
						{names.people.map((p) => (
							<li key={p.id} className="py-1">
								<Tick
									label={p.name}
									checked={chosen.people.includes(p.id)}
									onChange={() => onChange({ ...chosen, people: swap(chosen.people, p.id) })}
								/>
								{names.agents
									.filter((a) => a.person_id === p.id)
									.map((a) => (
										<Tick
											key={a.id}
											inner
											label={a.name}
											of={p.name}
											checked={chosen.agents.includes(a.id)}
											onChange={() => onChange({ ...chosen, agents: swap(chosen.agents, a.id) })}
										/>
									))}
							</li>
						))}
					</ul>
					<p id={`${id}-about`} className="m-0 pt-1.5 text-xs text-muted-foreground">
						Choosing a person doesn’t choose their agents. An agent is listed once it has run.
					</p>
					{wrong && (
						<p id={`${id}-why`} role="alert" className={cn(FIELD_ERROR, 'pt-1.5')}>
							{NOBODY}
						</p>
					)}
				</fieldset>
			)}
		</div>
	);
}

function Tick({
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

// ─── limits ──────────────────────────────────────────────────────────────────

/** What is written in the two boxes. Empty: no limit. */
export interface LimitTexts {
	person: string;
	agent: string;
}
const SCOPES = ['person', 'agent'] as const;

export const limitTexts = (d: Defaults): LimitTexts => ({
	person: d.person_usd === null ? '' : amount(d.person_usd).slice(1),
	agent: d.agent_usd === null ? '' : amount(d.agent_usd).slice(1),
});
export const noLimits = (t: LimitTexts) => SCOPES.every((s) => t[s].trim() === '');
export const badLimit = (t: LimitTexts) =>
	SCOPES.some((s) => t[s].trim() !== '' && readAmount(t[s]) === null);

/** Only what differs from what there is. */
export async function saveLimits(texts: LimitTexts, was: Defaults): Promise<void> {
	for (const scope of SCOPES) {
		const usd = readAmount(texts[scope]);
		if (usd === was[`${scope}_usd`]) continue;
		await spendingSetLimit(scope, null, usd === null ? { kind: 'none' } : { kind: 'amount', usd });
	}
}

export function LimitFields({
	texts,
	needed,
	disabled,
	tried,
	onChange,
}: {
	texts: LimitTexts;
	/** Sharing with everyone needs one. */
	needed: boolean;
	disabled: boolean;
	tried: boolean;
	onChange: (texts: LimitTexts) => void;
}) {
	const id = useId();
	const missing = tried && needed && noLimits(texts);
	const box = (scope: 'person' | 'agent', label: string, about: string) => {
		const wrong = tried && texts[scope].trim() !== '' && readAmount(texts[scope]) === null;
		const why = wrong ? `${id}-${scope}-why` : missing ? `${id}-why` : `${id}-${scope}-about`;
		return (
			<div className="flex min-w-0 flex-1 basis-48 flex-col gap-1">
				<label htmlFor={`${id}-${scope}`} className="text-[13px] text-foreground">
					{label}
				</label>
				<div className="flex items-center gap-2">
					<span aria-hidden className="text-[13px] text-muted-foreground">
						$
					</span>
					<input
						id={`${id}-${scope}`}
						inputMode="decimal"
						autoComplete="off"
						placeholder="No limit"
						disabled={disabled}
						value={texts[scope]}
						onChange={(e) => onChange({ ...texts, [scope]: e.target.value })}
						aria-invalid={wrong || missing || undefined}
						aria-describedby={why}
						className={cn(FIELD, 'max-w-32 tabular-nums')}
					/>
				</div>
				{wrong ? (
					<p id={why} role="alert" className={FIELD_ERROR}>
						{NOT_AN_AMOUNT}
					</p>
				) : (
					<p id={`${id}-${scope}-about`} className={HINT}>
						{about}
					</p>
				)}
			</div>
		);
	};
	return (
		<fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
			<legend className={cn(LABEL, 'mb-1.5 p-0')}>Limits for a month, in dollars</legend>
			<div className="flex flex-wrap gap-x-6 gap-y-3">
				{box('person', 'Each person', 'Their agents count towards it.')}
				{box('agent', 'Each agent', 'Leave a box empty for no limit.')}
			</div>
			{missing && (
				<p id={`${id}-why`} role="alert" className={FIELD_ERROR}>
					{NEEDS_A_LIMIT}
				</p>
			)}
			<p className={HINT}>
				These are the default limits on the Spending page, where one person or agent can also have
				their own. At a limit it stops and asks you. Only you can let it go on. An answer that is
				already running finishes, so the total can end a little over.
			</p>
		</fieldset>
	);
}
