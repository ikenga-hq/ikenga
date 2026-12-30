// Changing a key that is shared already: its name, who may use it, the key
// itself, and ending it.

import { useQuery } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';

import { type AiService, whyRefused } from '@/lib/ai-accounts';
import { invalidateSpending, spendingQueryOptions } from '@/lib/queries/spending';
import { queryClient } from '@/lib/query-client';
import {
	type AiAccounts,
	aiKeyChange,
	aiKeyShare,
	aiKeyStop,
	type SharedKey,
	type SharedKeyUse,
} from '@/lib/tauri-cmd';
import { ConfirmDialog, FIELD, LABEL } from '@/shell/people/parts';
import { Sheet, useChange } from '@/shell/people/sheet';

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

export type Changing = 'name' | 'who' | 'key' | 'stop';

interface Props {
	service: AiService;
	shared: SharedKey;
	data: AiAccounts;
	onClose: () => void;
	onDone: (data: AiAccounts, said: string) => void;
	onSignIn: (() => void) | null;
}

export function ChangeKey({ what, ...props }: Props & { what: Changing }) {
	switch (what) {
		case 'name':
			return <Rename {...props} />;
		case 'who':
			return <ChangeWho {...props} />;
		case 'key':
			return <Replace {...props} />;
		default:
			return <Stop {...props} />;
	}
}

function Rename({ service, shared, onClose, onDone }: Props) {
	const id = useId();
	const [name, setName] = useState(shared.name);
	const { busy, error, run } = useChange(onDone, 'The name wasn’t changed.', (e) =>
		whyRefused(service.id, e)
	);
	return (
		<Sheet
			state="ai-key-name"
			title={`Rename the shared ${service.key} key`}
			about="Everyone who can use it sees this name."
			act="Rename"
			acting="Renaming…"
			busy={busy}
			error={error}
			ready={name.trim() !== ''}
			onClose={onClose}
			onSubmit={() =>
				name.trim() && void run(() => aiKeyChange(service.id, { name: name.trim() }), 'Renamed.')
			}
		>
			<div className="flex flex-col gap-1.5">
				<label htmlFor={id} className={LABEL}>
					Name
				</label>
				<input
					id={id}
					value={name}
					maxLength={80}
					autoComplete="off"
					disabled={busy}
					onChange={(e) => setName(e.target.value)}
					className={FIELD}
				/>
			</div>
		</Sheet>
	);
}

function ChangeWho({ service, shared, data, onClose, onDone }: Props) {
	const spending = useQuery(spendingQueryOptions(null), queryClient);
	const defaults = spending.data?.defaults ?? null;
	const [use, setUse] = useState<SharedKeyUse>(() =>
		shared.use.kind === 'everyone'
			? shared.use
			: {
					// Whoever is gone can't be shown, so they are not kept either.
					kind: 'chosen',
					people: shared.use.people.filter((id) => data.people.some((p) => p.id === id)),
					agents: shared.use.agents.filter((id) => data.agents.some((a) => a.id === id)),
				}
	);
	const [tried, setTried] = useState(false);
	const [written, setWritten] = useState<LimitTexts | null>(null);
	const { busy, error, run } = useChange(onDone, 'Who can use it wasn’t changed.', (e) =>
		whyRefused(service.id, e)
	);
	const everyone = use.kind === 'everyone';
	// Only asked for where there is none: they are changed on the Spending page.
	const asks = everyone && defaults !== null && noLimits(limitTexts(defaults));
	const limits = written ?? { person: '', agent: '' };
	return (
		<Sheet
			state="ai-key-who"
			title={`Who can use the shared ${service.key} key`}
			about="Someone you take out can’t use it from then on, also in what is running now. Nothing moves to another account by itself."
			act="Save"
			acting="Saving…"
			busy={busy}
			error={error}
			onClose={onClose}
			onSubmit={() => {
				setTried(true);
				if (nobody(use) || (asks && (noLimits(limits) || badLimit(limits)))) return;
				void run(async () => {
					if (asks && defaults) {
						await saveLimits(limits, defaults);
						void invalidateSpending(queryClient);
					}
					return aiKeyChange(service.id, { use });
				}, 'Changed who can use it.');
			}}
		>
			<WhoFields use={use} names={data} disabled={busy} tried={tried} onChange={setUse} />
			{asks && (
				<LimitFields texts={limits} needed disabled={busy} tried={tried} onChange={setWritten} />
			)}
		</Sheet>
	);
}

function Replace({ service, shared, onClose, onDone, onSignIn }: Props) {
	const held = useRef<string | null>(null);
	const [works, setWorks] = useState(false);
	const { busy, error, run } = useChange(onDone, 'The key wasn’t replaced.', (e) =>
		whyRefused(service.id, e)
	);
	return (
		<Sheet
			state="ai-key-replace"
			title={`Replace the shared ${service.key} key`}
			about={`The new key takes the place of the one that ends in ${shared.last4}. The name, who can use it and the limits stay the same.`}
			act="Replace the key"
			acting="Replacing…"
			busy={busy}
			error={error}
			ready={works}
			onClose={onClose}
			onSubmit={() => {
				const key = held.current;
				if (!key || !works) return;
				void run(async () => {
					const next = await aiKeyShare(service.id, {
						name: shared.name,
						key,
						use: shared.use,
					});
					held.current = null;
					return next;
				}, 'The key was replaced.');
			}}
		>
			<KeyField
				service={service}
				held={held}
				disabled={busy}
				onWorks={setWorks}
				onSignIn={onSignIn}
			/>
			<p className="m-0 text-muted-foreground">
				{service.program} conversations and terminals that run on the old key stop. Send the message
				again, or open the terminal again, to go on with the new one.
			</p>
			<p className="m-0 text-muted-foreground">
				Ikenga erases the old key here. Delete it {service.at} too, if nothing else uses it.
			</p>
		</Sheet>
	);
}

function Stop({ service, shared, onClose, onDone }: Props) {
	const { busy, error, run } = useChange(onDone, 'It’s still shared.', (e) =>
		whyRefused(service.id, e)
	);
	return (
		<ConfirmDialog
			open
			state="ai-key-stop"
			title={`Stop sharing ${shared.name}?`}
			keep="Keep sharing"
			act="Stop sharing"
			acting="Stopping…"
			busy={busy}
			error={error}
			byPerson
			onClose={onClose}
			onConfirm={() => void run(() => aiKeyStop(service.id), 'The key is no longer shared.')}
		>
			<p className="m-0">
				{service.program} conversations and terminals that run on it stop at once, also in the
				middle of an answer. Files they changed stay changed, and the conversations stay.
			</p>
			<p className="m-0 text-muted-foreground">
				Nothing moves to another account by itself. People can start again on their own{' '}
				{service.program} sign-in.
			</p>
			<p className="m-0 text-muted-foreground">
				Ikenga erases the key here. It still works at {service.name} until you delete it{' '}
				{service.id === 'openrouter' ? 'there' : service.at}.
			</p>
		</ConfirmDialog>
	);
}
