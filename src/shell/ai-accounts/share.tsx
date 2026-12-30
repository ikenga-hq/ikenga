// The owner shares one key: its name, the key, who, and the limits.

import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';

import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import { type AiService, refusal, whyRefused } from '@/lib/ai-accounts';
import { personOnly } from '@/lib/person-only';
import { invalidateSpending, spendingQueryOptions } from '@/lib/queries/spending';
import { queryClient } from '@/lib/query-client';
import { type AiAccounts, type AiProvider, aiKeyShare, type SharedKeyUse } from '@/lib/tauri-cmd';
import { CARD } from '@/shell/home/section';
import { FIELD, FIELD_ERROR, LABEL } from '@/shell/people/parts';
import { SettingsFailed, SettingsLoading } from '@/shell/settings/section';

import { KeyField } from './key-field';
import {
	badLimit,
	LimitFields,
	type LimitTexts,
	limitTexts,
	nobody,
	noLimits,
	saveLimits,
	WhoFields,
} from './who';
import { OpenKeys } from './wrong-token';

export function ShareKey({
	service,
	data,
	onSignIn,
	onCancel,
	onShared,
}: {
	service: AiService;
	data: AiAccounts;
	onSignIn: (() => void) | null;
	onCancel: () => void;
	onShared: (data: AiAccounts) => void;
}) {
	const id = useId();
	const title = useRef<HTMLHeadingElement>(null);
	const held = useRef<string | null>(null);
	const spending = useQuery(spendingQueryOptions(null), queryClient);
	const defaults = spending.data?.defaults ?? null;
	const [name, setName] = useState(`${service.key}, shared key`);
	const [works, setWorks] = useState(false);
	const [use, setUse] = useState<SharedKeyUse>({ kind: 'everyone' });
	/** `null` until someone changes one: they follow what is set. */
	const [written, setWritten] = useState<LimitTexts | null>(null);
	const [tried, setTried] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => title.current?.focus(), []);

	const limits = written ?? (defaults && limitTexts(defaults));
	const everyone = use.kind === 'everyone';
	const wrong =
		!name.trim() ||
		!works ||
		nobody(use) ||
		!limits ||
		badLimit(limits) ||
		(everyone && noLimits(limits));

	async function share() {
		if (busy) return;
		setTried(true);
		setError(null);
		const key = held.current;
		if (wrong || !key || !limits || !defaults) return;
		setBusy(true);
		let step: 'limits' | 'key' = 'limits';
		try {
			await saveLimits(limits, defaults);
			step = 'key';
			const next = await aiKeyShare(service.id, { name: name.trim(), key, use });
			held.current = null;
			onShared(next);
		} catch (e) {
			setError(
				step === 'limits'
					? `The limits weren’t saved, so the key wasn’t shared. ${refusal(e).message}`
					: `The key wasn’t shared. ${whyRefused(service.id, e)}`
			);
			setBusy(false);
		} finally {
			void invalidateSpending(queryClient);
		}
	}

	return (
		<div className="flex flex-col gap-6 @min-[52rem]/ai:flex-row @min-[52rem]/ai:items-start">
			<form
				aria-labelledby={`${id}-title`}
				noValidate
				className={cn(CARD, 'flex min-w-0 flex-1 flex-col gap-5 px-4 py-4')}
				onSubmit={(e) => {
					e.preventDefault();
					void share();
				}}
			>
				<div>
					<h2
						ref={title}
						id={`${id}-title`}
						tabIndex={-1}
						className="m-0 text-sm font-semibold text-foreground outline-none"
					>
						Share {service.aKey}
					</h2>
					<p className="m-0 pt-0.5 text-xs leading-relaxed text-muted-foreground">
						The people and agents you choose run {service.program} on it. The bill goes to the
						account the key belongs to.
					</p>
				</div>
				<div className="flex flex-col gap-1.5">
					<label htmlFor={`${id}-name`} className={LABEL}>
						Name
					</label>
					<input
						id={`${id}-name`}
						value={name}
						maxLength={80}
						autoComplete="off"
						disabled={busy}
						onChange={(e) => setName(e.target.value)}
						aria-invalid={(tried && !name.trim()) || undefined}
						aria-describedby={tried && !name.trim() ? `${id}-name-why` : undefined}
						className={FIELD}
					/>
					{tried && !name.trim() && (
						<p id={`${id}-name-why`} role="alert" className={FIELD_ERROR}>
							Give it a name, so people know what they run on.
						</p>
					)}
				</div>
				<div className="flex flex-col gap-1.5">
					<KeyField
						service={service}
						held={held}
						disabled={busy}
						onWorks={setWorks}
						onSignIn={onSignIn}
					/>
					{tried && !works && (
						<p role="alert" className={FIELD_ERROR}>
							Paste a key that works first.
						</p>
					)}
				</div>
				<WhoFields use={use} names={data} disabled={busy} tried={tried} onChange={setUse} />
				{limits ? (
					<LimitFields
						texts={limits}
						needed={everyone}
						disabled={busy}
						tried={tried}
						onChange={setWritten}
					/>
				) : spending.isError ? (
					<SettingsFailed
						what="Couldn’t read the spending limits"
						why={refusal(spending.error).message}
						onRetry={() => void spending.refetch()}
					/>
				) : (
					<SettingsLoading label="Reading the spending limits…" />
				)}
				{error && (
					<p role="alert" className={FIELD_ERROR}>
						{error}
					</p>
				)}
				<div className="flex flex-wrap gap-2 border-t border-border-soft pt-4">
					<PanelButton {...personOnly} type="submit" kind="primary" disabled={busy || !limits}>
						{busy ? 'Sharing…' : everyone ? 'Share with everyone' : 'Share with those I chose'}
					</PanelButton>
					<PanelButton kind="quiet" disabled={busy} onClick={onCancel}>
						Cancel
					</PanelButton>
				</div>
			</form>
			<BeforeYouShare service={service} />
		</div>
	);
}

/** What to set where the key is made: a limit there holds whatever happens here. */
const BEFORE: Record<AiProvider, { first: string; rest: string }[]> = {
	anthropic: [
		{
			first: 'Give the key its own workspace',
			rest: 'in the Claude Console, so nothing else spends from it.',
		},
		{
			first: 'Set that workspace’s monthly limit.',
			rest: 'Anthropic then stops the key, whatever happens here.',
		},
		{
			first: 'Turn off automatic top-up,',
			rest: 'so the credit you paid for can’t refill itself.',
		},
	],
	openai: [
		{
			first: 'Give the key its own project',
			rest: 'on the OpenAI Platform, so nothing else spends from it.',
		},
		{
			first: 'Set that project’s monthly spend limit, and enforce it.',
			rest: 'Turn on “Enforce a hard limit” under its Limits. An alert alone stops nothing.',
		},
		{
			first: 'Turn off automatic top-up,',
			rest: 'so the credit you paid for can’t refill itself.',
		},
	],
	openrouter: [
		{
			first: 'Make a key just for this',
			rest: 'at OpenRouter, so nothing else spends from it.',
		},
		{
			first: 'Give the key a credit limit that resets monthly.',
			rest: 'OpenRouter then stops the key, whatever happens here.',
		},
		{
			first: 'Turn off automatic top-up,',
			rest: 'so the credit you paid for can’t refill itself.',
		},
	],
};

function BeforeYouShare({ service }: { service: AiService }) {
	const id = useId();
	return (
		<aside
			aria-labelledby={id}
			className="text-[13px] leading-relaxed text-muted-foreground @min-[52rem]/ai:w-72 @min-[52rem]/ai:shrink-0"
		>
			<h2 id={id} className="m-0 text-sm font-semibold text-foreground">
				Before you share it
			</h2>
			<ol className="m-0 flex list-decimal flex-col gap-2 py-2 pl-5">
				{BEFORE[service.id].map(({ first, rest }) => (
					<li key={first}>
						<b className="font-medium text-foreground">{first}</b> {rest}
					</li>
				))}
			</ol>
			<OpenKeys service={service} />
			<p className="m-0 pt-3">
				<b className="font-medium text-foreground">Nobody sees the key.</b> Ikenga keeps it on this
				server and adds it to each request, so no person or agent is given it.
			</p>
		</aside>
	);
}
