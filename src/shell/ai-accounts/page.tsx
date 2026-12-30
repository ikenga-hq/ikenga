// Settings › AI accounts: the shared keys, a person's own sign-ins, and what
// their new conversations start with.
//
// - Only a server that people sign in to can share a key (`available`).
//   Elsewhere the page says so, and shows the own sign-ins.
// - The owner shares, changes and stops them (`can_manage`). Anyone else sees a
//   key only where they may use it.

import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';

import { PanelButton } from '@/components/ui/panel-button';
import {
	AI_PROVIDERS,
	AI_SERVICES,
	type AiService,
	keyTrouble,
	refusal,
	usableKey,
	whoUses,
} from '@/lib/ai-accounts';
import { usePaneStore } from '@/lib/panes/pane-store';
import { keepAiAccounts, useAiAccounts } from '@/lib/queries/ai-accounts';
import { queryClient } from '@/lib/query-client';
import {
	type AiAccount,
	type AiAccounts,
	type AiProvider,
	aiAccountDefault,
	type DetectedAgent,
	detectAgents,
	type SharedKey,
} from '@/lib/tauri-cmd';
import { openLoginTerminal } from '@/shell/companion/login-terminal';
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
import { signInWords } from './wrong-token';

const SERVICES = AI_PROVIDERS.map((id) => AI_SERVICES[id]);

/** Each program asks for the sign-in itself, in a terminal. A server has no
 *  browser for Codex to open, so there it shows a code instead. */
function signIn(service: AiService, agent: DetectedAgent | undefined, server: boolean) {
	if (service.id === 'anthropic') {
		const sessionId = createClaudeTerminalSession({ account: 'own' }, 'Sign in to Claude');
		const { focusedId, addTab } = usePaneStore.getState();
		addTab(focusedId, { kind: 'terminal', sessionId });
		return;
	}
	if (!agent) return;
	const codex = ['login', ...(server ? ['--device-auth'] : [])];
	void openLoginTerminal(agent, {
		args: service.id === 'openai' ? codex : ['auth', 'login'],
		title: `Sign in to ${service.program}`,
	});
}

export function AiAccountsPage() {
	const accounts = useAiAccounts();
	const found = useOwnSignIns();
	const [sharing, setSharing] = useState<AiProvider | null>(null);
	const [said, setSaid] = useState('');
	const card = useRef<HTMLDivElement>(null);
	const data = accounts.data ?? null;
	/** `null` where its program isn't installed. */
	const signInTo = (service: AiService) => {
		const agent = found.data?.find((a) => a.id === service.engine);
		if (!agent && service.id !== 'anthropic') return null;
		return () => signIn(service, agent, data?.available ?? false);
	};
	const backTo = useRef<AiProvider | null>(null);
	const back = () => {
		backTo.current = sharing;
		setSharing(null);
	};
	// Once the card is drawn again: a frame can come before that.
	useEffect(() => {
		if (sharing || !backTo.current) return;
		card.current?.querySelector<HTMLElement>(`[data-service="${backTo.current}"] button`)?.focus();
		backTo.current = null;
	}, [sharing]);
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
							On an Ikenga server with accounts, the owner can share one Claude, OpenAI or
							OpenRouter key with everyone. Here, each program runs on your own sign-in.
						</Note>
						<OwnSignIns found={found} signInTo={signInTo} />
					</>
				) : sharing && data.can_manage ? (
					<ShareKey
						service={AI_SERVICES[sharing]}
						data={data}
						onSignIn={signInTo(AI_SERVICES[sharing])}
						onCancel={back}
						onShared={(next) => {
							changed(next, `The ${AI_SERVICES[sharing].key} key is shared.`);
							back();
						}}
					/>
				) : (
					<>
						<div ref={card}>
							<Shared
								data={data}
								signInTo={signInTo}
								onShare={(provider) => {
									setSaid('');
									setSharing(provider);
								}}
								onChanged={changed}
							/>
						</div>
						<OwnSignIns found={found} signInTo={signInTo} />
						<Default data={data} onChanged={changed} />
						{SERVICES.some((s) => data.providers[s.id].shared) && <HowItWorks />}
					</>
				)}
			</SettingsBody>
		</div>
	);
}

// ─── the shared keys ─────────────────────────────────────────────────────────

const STATE: Record<SharedKey['state'], (service: AiService) => React.ReactNode> = {
	working: () => <State tone="live">Works</State>,
	refused: () => <State tone="failed">Turned down</State>,
	unreachable: ({ name }) => <State tone="needs">Couldn’t reach {name}</State>,
};

type SignInTo = (service: AiService) => (() => void) | null;

function Shared({
	data,
	signInTo,
	onShare,
	onChanged,
}: {
	data: AiAccounts;
	signInTo: SignInTo;
	onShare: (provider: AiProvider) => void;
	onChanged: (data: AiAccounts, said: string) => void;
}) {
	const none = SERVICES.every((s) => !data.providers[s.id].shared);
	if (none && !data.can_manage) {
		return (
			<SettingsCard flush title="Shared keys" anchor="shared-key">
				<EmptyCard title="There’s no shared key you can use">
					Your agents run on your own sign-ins. The owner can share a key with you.
				</EmptyCard>
			</SettingsCard>
		);
	}
	return (
		<SettingsCard
			title="Shared keys"
			anchor="shared-key"
			desc={
				data.can_manage
					? 'Share one key, and everyone here can run on it without a plan of their own. You set the limits first, and nobody sees the key.'
					: undefined
			}
		>
			{SERVICES.map((service) => {
				const { shared } = data.providers[service.id];
				if (shared) {
					return (
						<SharedOne
							key={service.id}
							service={service}
							shared={shared}
							data={data}
							onSignIn={signInTo(service)}
							onChanged={onChanged}
						/>
					);
				}
				if (!data.can_manage) return null;
				return (
					<div key={service.id} data-service={service.id}>
						<SettingsRow
							label={service.name}
							desc={`Runs ${service.program}. Not shared yet.${
								service.id === 'openrouter' ? ' For the models OpenRouter has.' : ''
							}`}
						>
							<PanelButton kind="outline" onClick={() => onShare(service.id)}>
								Share {service.aKey}
							</PanelButton>
						</SettingsRow>
					</div>
				);
			})}
		</SettingsCard>
	);
}

function SharedOne({
	service,
	shared,
	data,
	onSignIn,
	onChanged,
}: {
	service: AiService;
	shared: SharedKey;
	data: AiAccounts;
	onSignIn: (() => void) | null;
	onChanged: (data: AiAccounts, said: string) => void;
}) {
	const id = useId();
	const [changing, setChanging] = useState<Changing | null>(null);
	const from = useRef<HTMLElement | null>(null);
	const close = () => {
		setChanging(null);
		requestAnimationFrame(() => from.current?.isConnected && from.current.focus());
	};
	const trouble = keyTrouble(service, shared.state, data.can_manage);
	const open = (what: Changing) => (e: React.MouseEvent<HTMLElement>) => {
		from.current = e.currentTarget;
		setChanging(what);
	};
	return (
		<section
			aria-labelledby={id}
			className="flex flex-col gap-3 px-4 py-3.5"
			data-service={service.id}
			data-shared-key={shared.state}
		>
			<div className="flex flex-wrap items-center gap-x-6 gap-y-2">
				<div className="min-w-0 flex-1 basis-64">
					<h3
						id={id}
						className="m-0 text-[13px] font-medium text-foreground [overflow-wrap:anywhere]"
					>
						{shared.name}
					</h3>
					<p className="m-0 pt-0.5 text-xs leading-relaxed text-muted-foreground">
						From {service.name}, for {service.program}. Ends in{' '}
						<span className="font-mono text-foreground">{shared.last4}</span>. Tested{' '}
						{ago(shared.tested_at, Date.now())}.
					</p>
				</div>
				{STATE[shared.state](service)}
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
			{changing && (
				<ChangeKey
					what={changing}
					service={service}
					shared={shared}
					data={data}
					onClose={close}
					onSignIn={
						onSignIn &&
						(() => {
							setChanging(null);
							onSignIn();
						})
					}
					onDone={(next, words) => {
						close();
						onChanged(next, words);
					}}
				/>
			)}
		</section>
	);
}

// ─── your own ────────────────────────────────────────────────────────────────

/** The programs on the computer that runs Ikenga, for this person. */
function useOwnSignIns() {
	return useQuery(
		{
			queryKey: ['settings', 'agent', 'detect'],
			queryFn: detectAgents,
			refetchOnWindowFocus: true,
		},
		queryClient
	);
}

function OwnSignIns({
	found,
	signInTo,
}: {
	found: ReturnType<typeof useOwnSignIns>;
	signInTo: SignInTo;
}) {
	return (
		<SettingsCard
			title="Your own sign-ins"
			anchor="own-claude"
			desc="Only you and your agents run on these, and they aren’t counted towards a limit here."
		>
			{SERVICES.map((service) => {
				const agent = found.data?.find((a) => a.id === service.engine);
				const known = agent && !agent.unavailable ? agent.authed : null;
				const go = agent && known !== true ? signInTo(service) : null;
				return (
					<SettingsRow key={service.id} label={service.installed} desc={`${service.plan}.`}>
						<div className="flex flex-wrap items-center gap-3">
							{found.isPending ? (
								<State tone="quiet">Checking…</State>
							) : found.data && !agent ? (
								<State tone="quiet">Not installed</State>
							) : known === true ? (
								<State tone="live">Signed in</State>
							) : known === false ? (
								<State tone="needs">Not signed in</State>
							) : (
								<State tone="quiet">Couldn’t check</State>
							)}
							{go && (
								<PanelButton kind="outline" onClick={go}>
									{signInWords(service)}
								</PanelButton>
							)}
						</div>
					</SettingsRow>
				);
			})}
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
	const [picked, setPicked] = useState<{ for: AiProvider; account: AiAccount } | null>(null);
	const [error, setError] = useState<string | null>(null);
	const may = SERVICES.filter((s) => usableKey(data, s.id));
	async function choose({ id, program }: AiService, account: AiAccount) {
		setPicked({ for: id, account });
		setError(null);
		try {
			onChanged(
				await aiAccountDefault(id, account),
				`New ${program} conversations start with ${
					account === 'shared' ? 'the shared key' : 'your own sign-in'
				}.`
			);
		} catch (e) {
			setError(`This wasn’t changed. ${refusal(e).message}`);
		} finally {
			setPicked(null);
		}
	}
	return (
		<SettingsCard
			title="What your new work starts with"
			anchor="account-default"
			desc={
				may.length > 0
					? 'Your agents follow this too. You can change it for one conversation or terminal as you start it. What is open now keeps what it began with.'
					: undefined
			}
		>
			{may.map((service) => {
				const label = `New ${service.program} conversations and terminals`;
				return (
					<SettingsRow key={service.id} label={label}>
						<Choice<AiAccount>
							label={`${label} start with`}
							value={
								picked?.for === service.id ? picked.account : data.providers[service.id].me.default
							}
							disabled={picked !== null}
							options={[
								{ value: 'shared', label: 'The shared key' },
								{ value: 'own', label: 'Your own sign-in' },
							]}
							onChange={(v) => void choose(service, v)}
						/>
					</SettingsRow>
				);
			})}
			{may.length === 0 && (
				<SettingsRow
					label="New conversations and terminals"
					desc="They start with your own sign-in. Once a key is shared with you, you can choose here."
				>
					<span className="text-[13px] text-foreground">Your own sign-in</span>
				</SettingsRow>
			)}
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
				How shared keys work
			</h2>
			<ul className="m-0 flex max-w-[80ch] list-disc flex-col gap-1 pt-1.5 pl-5">
				<li>
					At a spending limit, conversations and terminals on a shared key stop, and the owner is
					asked. An answer that is already running finishes.
				</li>
				<li>
					Costs are worked out from Anthropic’s and OpenAI’s list prices. OpenRouter says what each
					answer cost. Their bills are the final word.
				</li>
				<li>
					Nothing moves from one account to the other by itself. If one can’t be used, the work
					stops and says so.
				</li>
				<li>Nobody sees a key, and no agent is given it.</li>
			</ul>
		</section>
	);
}
