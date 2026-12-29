// Settings › AI accounts: the shared Claude key, a person's own sign-in, and
// what their new conversations start with.
//
// - Only a server that people sign in to can share a key (`available`).
//   Elsewhere the page says so, and shows the own sign-in.
// - The owner shares, changes and stops it (`can_manage`). Anyone else sees the
//   key only where they may use it.

import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type ReactNode, useId, useRef, useState } from 'react';

import { PanelButton } from '@/components/ui/panel-button';
import { keyTrouble, refusal, whoUses } from '@/lib/ai-accounts';
import { usePaneStore } from '@/lib/panes/pane-store';
import { keepAiAccounts, useAiAccounts } from '@/lib/queries/ai-accounts';
import { queryClient } from '@/lib/query-client';
import {
	type AiAccount,
	type AiAccounts,
	aiAccountDefault,
	detectAgents,
	type SharedKey,
} from '@/lib/tauri-cmd';
import { CARD } from '@/shell/home/section';
import { EmptyCard, FIELD_ERROR, LINK_BUTTON, Note } from '@/shell/people/parts';
import { ago } from '@/shell/people/when';
import {
	Choice,
	SettingsBody,
	SettingsCard,
	SettingsFailed,
	SettingsLoading,
	SettingsRow,
	State,
} from '@/shell/settings/section';
import { createClaudeTerminalSession } from '@/terminal/single-terminal';

import { ChangeKey, type Changing } from './change';
import { ShareKey } from './share';

/** Claude Code asks for the sign-in itself, in a terminal. */
function signIn() {
	const sessionId = createClaudeTerminalSession({ account: 'own' }, 'Sign in to Claude');
	const { focusedId, addTab } = usePaneStore.getState();
	addTab(focusedId, { kind: 'terminal', sessionId });
}

export function AiAccountsPage() {
	const accounts = useAiAccounts();
	const [sharing, setSharing] = useState(false);
	const [said, setSaid] = useState('');
	const card = useRef<HTMLDivElement>(null);
	const data = accounts.data ?? null;
	const back = () => {
		setSharing(false);
		requestAnimationFrame(() => card.current?.querySelector('button')?.focus());
	};
	const changed = (next: AiAccounts, words: string) => {
		keepAiAccounts(next);
		setSaid(words);
	};

	return (
		<div
			data-ai-accounts={data ? 'ready' : accounts.isPending ? 'loading' : 'failed'}
			// `relative`: words for a screen reader stay in the part that scrolls.
			className="@container/ai relative"
		>
			<span role="status" className="sr-only">
				{said}
			</span>
			<SettingsBody>
				{accounts.isError && data && (
					<Note tone="failed" title="Couldn’t refresh this. It may be out of date.">
						{refusal(accounts.error).message}
					</Note>
				)}
				{accounts.isPending ? (
					<div className={CARD}>
						<SettingsLoading label="Reading the AI accounts…" />
					</div>
				) : accounts.isError && !data ? (
					<div className={CARD}>
						<SettingsFailed
							what="Couldn’t read the AI accounts"
							why={refusal(accounts.error).message}
							onRetry={() => void accounts.refetch()}
						/>
					</div>
				) : !data?.available ? (
					<>
						<Note tone="info" title="A shared key needs a server people sign in to">
							On an Ikenga server with accounts, the owner can share one Claude key with everyone.
							Here, Claude runs on your own sign-in.
						</Note>
						<OwnSignIn />
					</>
				) : sharing && data.can_manage ? (
					<ShareKey
						data={data}
						onSignIn={signIn}
						onCancel={back}
						onShared={(next) => {
							changed(next, 'The key is shared.');
							back();
						}}
					/>
				) : (
					<>
						<div ref={card}>
							<Shared
								data={data}
								onShare={() => {
									setSaid('');
									setSharing(true);
								}}
								onChanged={changed}
							/>
						</div>
						<OwnSignIn />
						<Default data={data} onChanged={changed} />
						{data.shared && <HowItWorks />}
					</>
				)}
			</SettingsBody>
		</div>
	);
}

// ─── the shared key ──────────────────────────────────────────────────────────

const STATE: Record<SharedKey['state'], ReactNode> = {
	working: <State tone="live">Works</State>,
	refused: <State tone="failed">Turned down</State>,
	unreachable: <State tone="needs">Couldn’t reach Anthropic</State>,
};

function Shared({
	data,
	onShare,
	onChanged,
}: {
	data: AiAccounts;
	onShare: () => void;
	onChanged: (data: AiAccounts, said: string) => void;
}) {
	const [changing, setChanging] = useState<Changing | null>(null);
	const from = useRef<HTMLElement | null>(null);
	const { shared } = data;
	const close = () => {
		setChanging(null);
		requestAnimationFrame(() => from.current?.isConnected && from.current.focus());
	};
	if (!shared) {
		return (
			<SettingsCard flush title="Shared Claude key" anchor="shared-key">
				{data.can_manage ? (
					<EmptyCard
						title="No key is shared yet"
						action={
							<PanelButton kind="primary" onClick={onShare}>
								Share a key with everyone
							</PanelButton>
						}
					>
						Share one key from the Claude Console, and everyone here can run Claude without a plan
						of their own. You set the limits first, and nobody sees the key.
					</EmptyCard>
				) : (
					<EmptyCard title="There’s no shared key you can use">
						Your agents run on your own Claude sign-in. The owner can share a key with you.
					</EmptyCard>
				)}
			</SettingsCard>
		);
	}
	const trouble = keyTrouble(shared.state, data.can_manage);
	const open = (what: Changing) => (e: React.MouseEvent<HTMLElement>) => {
		from.current = e.currentTarget;
		setChanging(what);
	};
	return (
		<SettingsCard title="Shared Claude key" anchor="shared-key">
			<div className="flex flex-col gap-3 px-4 py-3.5" data-shared-key={shared.state}>
				<div className="flex flex-wrap items-center gap-x-6 gap-y-2">
					<div className="min-w-0 flex-1 basis-64">
						<p className="m-0 text-[13px] font-medium text-foreground [overflow-wrap:anywhere]">
							{shared.name}
						</p>
						<p className="m-0 pt-0.5 text-xs leading-relaxed text-muted-foreground">
							Ends in <span className="font-mono text-foreground">{shared.last4}</span>. Tested{' '}
							{ago(shared.tested_at, Date.now())}.
						</p>
					</div>
					{STATE[shared.state]}
				</div>
				{trouble && (
					<Note tone={shared.state === 'refused' ? 'failed' : 'warn'}>
						{trouble}
						{` Seen ${ago(shared.state_at, Date.now())}.`}
					</Note>
				)}
				<dl className="m-0 text-[13px]">
					<dt className="text-xs text-muted-foreground">Who can use it</dt>
					<dd className="m-0 text-foreground [overflow-wrap:anywhere]">
						{whoUses(shared.use, data)}
					</dd>
				</dl>
				<div className="flex flex-wrap items-center gap-2 pt-1">
					<Link to="/settings/spending" className={LINK_BUTTON}>
						See spending
					</Link>
					{data.can_manage && (
						<>
							<PanelButton kind="outline" onClick={open('who')}>
								Change who can use it
							</PanelButton>
							<PanelButton kind="outline" onClick={open('key')}>
								Replace the key
							</PanelButton>
							<PanelButton kind="outline" onClick={open('name')}>
								Rename
							</PanelButton>
							<PanelButton kind="quiet" onClick={open('stop')}>
								Stop sharing
							</PanelButton>
						</>
					)}
				</div>
			</div>
			{changing && (
				<ChangeKey
					what={changing}
					shared={shared}
					data={data}
					onClose={close}
					onSignIn={() => {
						setChanging(null);
						signIn();
					}}
					onDone={(next, words) => {
						close();
						onChanged(next, words);
					}}
				/>
			)}
		</SettingsCard>
	);
}

// ─── your own ────────────────────────────────────────────────────────────────

/** Claude Code on the computer that runs Ikenga, for this person. */
function useOwnSignIn() {
	return useQuery(
		{
			queryKey: ['settings', 'agent', 'detect'],
			queryFn: detectAgents,
			refetchOnWindowFocus: true,
		},
		queryClient
	);
}

function OwnSignIn() {
	const found = useOwnSignIn();
	const claude = found.data?.find((a) => a.id === 'claude-code');
	const known = claude && !claude.unavailable ? claude.authed : null;
	return (
		<SettingsCard title="Your own sign-in" anchor="own-claude">
			<SettingsRow
				label="Claude Code"
				desc="Your own Claude plan. Only you and your agents run on it, and it isn’t counted towards a limit here."
			>
				<div className="flex flex-wrap items-center gap-3">
					{found.isPending ? (
						<State tone="quiet">Checking…</State>
					) : found.data && !claude ? (
						<State tone="quiet">Not installed</State>
					) : known === true ? (
						<State tone="live">Signed in</State>
					) : known === false ? (
						<State tone="needs">Not signed in</State>
					) : (
						<State tone="quiet">Couldn’t check</State>
					)}
					{claude && known !== true && (
						<PanelButton kind="outline" onClick={signIn}>
							Sign in with Claude
						</PanelButton>
					)}
				</div>
			</SettingsRow>
		</SettingsCard>
	);
}

function Default({
	data,
	onChanged,
}: {
	data: AiAccounts;
	onChanged: (data: AiAccounts, said: string) => void;
}) {
	const [picked, setPicked] = useState<AiAccount | null>(null);
	const [error, setError] = useState<string | null>(null);
	const may = data.me.may_use_shared && data.shared !== null;
	async function choose(next: AiAccount) {
		setPicked(next);
		setError(null);
		try {
			onChanged(
				await aiAccountDefault(next),
				next === 'shared'
					? 'New conversations start with the shared key.'
					: 'New conversations start with your own sign-in.'
			);
		} catch (e) {
			setError(`This wasn’t changed. ${refusal(e).message}`);
		} finally {
			setPicked(null);
		}
	}
	return (
		<SettingsCard title="What your new work starts with" anchor="account-default">
			<SettingsRow
				label="New Claude conversations and terminals"
				desc={
					may
						? 'Your agents follow this too. You can change it for one conversation or terminal as you start it. What is open now keeps what it began with.'
						: 'They start with your own sign-in. Once a key is shared with you, you can choose here.'
				}
			>
				{may ? (
					<Choice<AiAccount>
						label="New Claude conversations and terminals start with"
						value={picked ?? data.me.default}
						disabled={picked !== null}
						options={[
							{ value: 'shared', label: 'The shared key' },
							{ value: 'own', label: 'Your own sign-in' },
						]}
						onChange={(v) => void choose(v)}
					/>
				) : (
					<span className="text-[13px] text-foreground">Your own sign-in</span>
				)}
			</SettingsRow>
			{error && (
				<p role="alert" className={`${FIELD_ERROR} px-4 py-3`}>
					{error}
				</p>
			)}
		</SettingsCard>
	);
}

function HowItWorks() {
	const id = useId();
	return (
		<section
			aria-labelledby={id}
			className="border-t border-border-soft pt-4 text-[13px] leading-relaxed text-muted-foreground"
		>
			<h2 id={id} className="m-0 text-sm font-semibold text-foreground">
				How the shared key works
			</h2>
			<ul className="m-0 flex max-w-[80ch] list-disc flex-col gap-1 pt-1.5 pl-5">
				<li>
					At a spending limit, conversations and terminals on it stop, and the owner is asked. An
					answer that is already running finishes.
				</li>
				<li>
					Its costs are worked out from Anthropic’s list prices. Their bill is the final word.
				</li>
				<li>
					Nothing moves from one account to the other by itself. If one can’t be used, Claude says
					so and stops.
				</li>
				<li>Nobody sees the key, and no agent is given it.</li>
			</ul>
		</section>
	);
}
