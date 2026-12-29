// Settings › Access › one agent: whose it is, all it can use, what it spends,
// and one button that stops all of it.
//
// - What it was given is changed here by the owner. Others only look, and may
//   stop their own.
// - It says what stopping doesn't reach, so nobody counts on more than it does.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowLeft } from 'lucide-react';
import { type MouseEvent, type ReactNode, useRef, useState } from 'react';

import { PanelButton } from '@/components/ui/panel-button';
import { accessOverview } from '@/lib/access/client';
import { AI_PROVIDERS, AI_SERVICES, refusal } from '@/lib/ai-accounts';
import { personOnly } from '@/lib/person-only';
import { keepAccessAgents } from '@/lib/queries/agents';
import { useAiAccounts } from '@/lib/queries/ai-accounts';
import { keepServices, useServices } from '@/lib/queries/services';
import { invalidateSpending, spendingQueryOptions } from '@/lib/queries/spending';
import { grantWords, isMore, levelName } from '@/lib/services';
import { allowed, amount, monthName, runsNotKnown, spent } from '@/lib/spending';
import {
	type AccessAgent,
	type AccessAgents,
	accessAgentAllow,
	accessAgentStop,
	type Services,
	type SpendLine,
} from '@/lib/tauri-cmd';
import { CARD } from '@/shell/home/section';
import { ConfirmDialog, FIELD_ERROR, LINK_BUTTON, Note } from '@/shell/people/parts';
import { useChange } from '@/shell/people/sheet';
import { ago } from '@/shell/people/when';
import { Give, type Giving } from '@/shell/services/give';
import {
	End,
	NoMoreAsking,
	type Opener,
	Requests,
	startOf,
	usedWords,
} from '@/shell/services/page';
import {
	SettingsBody,
	SettingsCard,
	SettingsEmpty,
	SettingsFailed,
	SettingsLoading,
	SettingsRow,
	State,
} from '@/shell/settings/section';
import { EditableLimit } from '@/shell/spending/limit';
import { Bar, HowClose, limitOf } from '@/shell/spending/spending';

import { useKnownAgents } from './known';

type Open =
	{ is: 'stop' } | { is: 'give'; start: Giving } | { is: 'end'; grant: Services['grants'][number] };

export function AgentPage({ id }: { id: string }) {
	const { agents, server, error, pending, retry } = useKnownAgents();
	const services = useServices();
	const [said, setSaid] = useState('');
	const [open, setOpen] = useState<Open | null>(null);
	const from = useRef<HTMLElement | null>(null);
	const root = useRef<HTMLDivElement>(null);
	const agent = agents?.find((a) => a.id === id);
	const data = services.data?.available ? services.data : null;

	const close = () => {
		setOpen(null);
		requestAnimationFrame(() => {
			const to = from.current?.isConnected
				? from.current
				: root.current?.querySelector<HTMLElement>('h2');
			to?.focus();
		});
	};
	const show = (what: Open) => (e: MouseEvent<HTMLElement>) => {
		from.current = e.currentTarget;
		setSaid('');
		setOpen(what);
	};
	// The parts of GitHub's page that are used here only give and end.
	const opener: Opener = (what) => show(what as Open);
	const servicesDone = (next: Services, words: string) => {
		keepServices(next);
		setSaid(words);
		close();
	};
	const agentsDone = (next: AccessAgents, words: string) => {
		keepAccessAgents(next);
		setSaid(words);
		close();
	};

	return (
		<div
			ref={root}
			data-agent={agent ? 'ready' : pending ? 'loading' : agents ? 'unknown' : 'failed'}
			// `relative`: words for a screen reader stay in the part that scrolls.
			className="relative"
		>
			<span role="status" className="sr-only">
				{said}
			</span>
			<SettingsBody>
				<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
					<Link to="/settings/access" search={{}} className={LINK_BUTTON}>
						<ArrowLeft aria-hidden className="mr-1.5 h-3.5 w-3.5" />
						All of Access
					</Link>
					<div className="min-w-0">
						<h2
							tabIndex={-1}
							className="m-0 text-xl font-semibold text-foreground outline-none [overflow-wrap:anywhere]"
							style={{ fontFamily: 'var(--font-display)' }}
						>
							{agent?.name ?? 'Agent'}
						</h2>
						{agent && server && (
							<p className="m-0 text-xs text-muted-foreground">
								{agent.mine ? 'Works for you' : `Works for ${agent.person}`}
							</p>
						)}
					</div>
				</div>
				{agent ? (
					<>
						{server ? (
							<Leave agent={agent} onStop={show({ is: 'stop' })} onDone={agentsDone} />
						) : (
							<OnYourComputer />
						)}
						{server && (
							<CanUse
								agent={agent}
								services={services}
								data={data}
								give={(start) => show({ is: 'give', start })}
								end={(grant) => show({ is: 'end', grant })}
							/>
						)}
						<Spends agent={agent} />
						{data && (
							<>
								<Requests data={only(data, agent.id)} opener={opener} />
								{data.always.some((a) => a.subject_id === agent.id) && (
									<NoMoreAsking data={only(data, agent.id)} onDone={servicesDone} />
								)}
							</>
						)}
						{data?.can_manage && (
							<div>
								<Link to="/settings/audit" search={{ kind: 'access' }} className={LINK_BUTTON}>
									See each change in the audit log
								</Link>
							</div>
						)}
					</>
				) : (
					<div className={CARD}>
						{agents ? (
							<SettingsEmpty title="This agent isn’t here">
								It may have ended with its person’s access, or it works for somebody else.
							</SettingsEmpty>
						) : pending ? (
							<SettingsLoading label="Reading what this agent can use…" />
						) : (
							<SettingsFailed
								what="Couldn’t read what this agent can use"
								why={refusal(error).message}
								onRetry={retry}
							/>
						)}
					</div>
				)}
			</SettingsBody>
			{open?.is === 'stop' && agent && (
				<StopAll
					agent={agent}
					owner={data?.can_manage === true}
					onClose={close}
					onDone={agentsDone}
				/>
			)}
			{open?.is === 'give' && data && (
				<Give data={data} start={open.start} onClose={close} onDone={servicesDone} />
			)}
			{open?.is === 'end' && <End grant={open.grant} onClose={close} onDone={servicesDone} />}
		</div>
	);
}

const whose = (agent: AccessAgent) => (agent.mine ? 'you' : agent.person);

/** GitHub's part of it that is about one agent. */
const only = (data: Services, id: string): Services => ({
	...data,
	asks: data.asks.filter((a) => a.agent_id === id),
	always: data.always.filter((a) => a.subject_id === id),
});

// ─── stopping it, and allowing it again ──────────────────────────────────────

function Leave({
	agent,
	onStop,
	onDone,
}: {
	agent: AccessAgent;
	onStop: (e: MouseEvent<HTMLElement>) => void;
	onDone: (data: AccessAgents, said: string) => void;
}) {
	const { stopped } = agent;
	const { busy, error, run } = useChange<AccessAgents>(onDone, 'It’s still stopped.');
	if (!stopped) {
		return (
			<div className={CARD} data-agent-access="allowed">
				<SettingsRow
					label="It can run, and use what is below"
					desc="Stopping it takes GitHub and the shared keys away at once, and it can’t start again. What it was given is kept for later."
				>
					<PanelButton kind="outline" onClick={onStop}>
						Stop all access
					</PanelButton>
				</SettingsRow>
			</div>
		);
	}
	const by = stopped.by_me ? 'you' : (stopped.by ?? 'someone who has left');
	return (
		<Note
			tone="failed"
			title={`All of ${agent.name}’s access is stopped`}
			data-agent-access="stopped"
			action={
				stopped.can_allow && (
					<PanelButton
						{...personOnly}
						kind="outline"
						disabled={busy}
						onClick={() =>
							void run(() => accessAgentAllow(agent.id), `${agent.name} is allowed again.`)
						}
					>
						{busy ? 'Allowing…' : 'Allow it again'}
					</PanelButton>
				)
			}
		>
			<p className="m-0">
				Stopped by {by} {ago(stopped.at, Date.now())}. It can’t start anything, and none of what is
				below counts until it’s allowed again.
				{!stopped.can_allow && ' Only the owner can allow it.'}
			</p>
			{error && (
				<p role="alert" className={FIELD_ERROR}>
					{error}
				</p>
			)}
		</Note>
	);
}

function StopAll({
	agent,
	owner,
	onClose,
	onDone,
}: {
	agent: AccessAgent;
	owner: boolean;
	onClose: () => void;
	onDone: (data: AccessAgents, said: string) => void;
}) {
	const { busy, error, run } = useChange<AccessAgents>(onDone, 'It wasn’t stopped.');
	const who = agent.mine ? 'your' : `${agent.person}’s`;
	return (
		<ConfirmDialog
			open
			state="agent-stop"
			title={`Stop all of ${agent.name}’s access?`}
			keep="Keep it"
			act="Stop all access"
			acting="Stopping…"
			busy={busy}
			error={error}
			byPerson
			onClose={onClose}
			onConfirm={() =>
				void run(() => accessAgentStop(agent.id), `All of ${agent.name}’s access is stopped.`)
			}
		>
			<p className="m-0">
				From now on it can’t start a conversation or a terminal, use GitHub through Ikenga, or use a
				shared key. {owner ? 'Only you can allow it again.' : 'You can allow it again yourself.'}
			</p>
			<p className="m-0">What it was given is kept, and counts again when it’s allowed.</p>
			<p className="m-0 text-muted-foreground">
				If it’s working now on {who} own sign-in, that isn’t cut off: stop it where it runs. This
				doesn’t change {who} own access, files or keys.
			</p>
		</ConfirmDialog>
	);
}

function OnYourComputer() {
	return (
		<Note
			tone="info"
			title="It runs as you"
			action={
				<Link to="/settings/access" search={{}} className={LINK_BUTTON}>
					See your keys
				</Link>
			}
		>
			On a computer of your own, an agent can ask Ikenga for any saved key, open the files that you
			can open, and use what you’re signed in to. On a server where everybody has an account, each
			agent has only what it’s given.
		</Note>
	);
}

// ─── what it can use ─────────────────────────────────────────────────────────

function CanUse({
	agent,
	services,
	data,
	give,
	end,
}: {
	agent: AccessAgent;
	services: ReturnType<typeof useServices>;
	data: Services | null;
	give: (start: Giving) => (e: MouseEvent<HTMLElement>) => void;
	end: (grant: Services['grants'][number]) => (e: MouseEvent<HTMLElement>) => void;
}) {
	return (
		<SettingsCard title="What it can use" anchor="agent-uses">
			{data ? (
				<Github agent={agent} data={data} give={give} end={end} />
			) : services.isPending ? (
				<SettingsLoading label="Reading what it can do on GitHub…" />
			) : (
				services.isError && (
					<SettingsFailed
						what="Couldn’t read what it can do on GitHub"
						why={refusal(services.error).message}
						onRetry={() => void services.refetch()}
					/>
				)
			)}
			<SharedKeys agent={agent} />
			<PersonsKeys agent={agent} />
		</SettingsCard>
	);
}

function Github({
	agent,
	data,
	give,
	end,
}: {
	agent: AccessAgent;
	data: Services;
	give: (start: Giving) => (e: MouseEvent<HTMLElement>) => void;
	end: (grant: Services['grants'][number]) => (e: MouseEvent<HTMLElement>) => void;
}) {
	const grant = data.grants.find((g) => g.scope === 'agent' && g.subject_id === agent.id);
	const has = grant && !grant.ended ? grant : null;
	const less = has && (has.person_level === null || isMore(has.level, has.person_level));
	const now = Date.now();
	const words = !data.key
		? 'Not connected yet.'
		: has
			? `${grantWords(has)}.`
			: grant?.ended
				? 'Its access has ended.'
				: 'Nothing was given to it.';
	return (
		<SettingsRow
			label="GitHub"
			anchor="agent-github"
			desc={
				<>
					<span className="block">{words}</span>
					{less && (
						<span className="block text-[var(--achievement-text)]">
							{has.person_level === null
								? `Nothing now, because ${whose(agent)} ${agent.mine ? 'have' : 'has'} no access.`
								: `“${levelName(has.person_level)}” now, because ${whose(agent)} ${agent.mine ? 'have' : 'has'} no more.`}
						</span>
					)}
					{has?.ask_before_deleting && has.level === 'use' && (
						<span className="block">It asks before it deletes something for good.</span>
					)}
					{grant && (
						<span className="block">
							Last 7 days: {usedWords(grant).toLowerCase()}.
							{grant.last_used_at !== null && ` Last ${ago(grant.last_used_at, now)}.`}
						</span>
					)}
				</>
			}
		>
			<div className="flex flex-wrap items-center gap-2">
				{data.can_manage && data.key && (
					<>
						<PanelButton
							kind={has ? 'quiet' : 'outline'}
							aria-label={
								has ? `Change what ${agent.name} can do on GitHub` : 'Give access to GitHub'
							}
							onClick={give(
								grant
									? startOf(grant)
									: { to: { scope: 'agent', subject_id: agent.id, name: agent.name } }
							)}
						>
							{has ? 'Change' : 'Give access'}
						</PanelButton>
						{has && (
							<PanelButton
								kind="quiet"
								aria-label={`End ${agent.name}’s access to GitHub`}
								onClick={end(has)}
							>
								End
							</PanelButton>
						)}
					</>
				)}
				<Link to="/settings/access" search={{ service: 'github' }} className={LINK_BUTTON}>
					Open GitHub
				</Link>
			</div>
		</SettingsRow>
	);
}

function SharedKeys({ agent }: { agent: AccessAgent }) {
	const accounts = useAiAccounts();
	const { data } = accounts;
	if (accounts.isPending) return <SettingsLoading label="Reading the shared keys…" />;
	if (!data) {
		return (
			<SettingsFailed
				what="Couldn’t read the shared keys"
				why={refusal(accounts.error).message}
				onRetry={() => void accounts.refetch()}
			/>
		);
	}
	const shared = AI_PROVIDERS.flatMap((p) => {
		const key = data.available ? data.providers[p]?.shared : null;
		if (!key) return [];
		const may = key.use.kind === 'everyone' || key.use.agents.includes(agent.id);
		return [{ ...AI_SERVICES[p], may, everyone: key.use.kind === 'everyone' }];
	});
	const link = (
		<Link to="/settings/ai-accounts" className={LINK_BUTTON} aria-label="Open AI accounts">
			{data.can_manage && shared.length > 0 ? 'Change' : 'Open AI accounts'}
		</Link>
	);
	if (shared.length === 0) {
		return (
			<SettingsRow
				label="Shared AI keys"
				desc={
					data.can_manage
						? 'No key is shared yet. It runs on its person’s own sign-in.'
						: 'None that you can use, so it runs on your own sign-in.'
				}
			>
				{link}
			</SettingsRow>
		);
	}
	return shared.map((s) => (
		<SettingsRow
			key={s.id}
			label={`The shared ${s.key} key`}
			anchor={`agent-key-${s.id}`}
			desc={
				s.may
					? `${s.everyone ? 'Everyone may use it, agents too.' : 'It was chosen for this agent.'} ${s.program} runs on it when that is picked.`
					: `It wasn’t chosen for this agent, so ${s.program} runs on ${agent.mine ? 'your' : 'its person’s'} own sign-in.`
			}
		>
			<div className="flex flex-wrap items-center gap-3">
				{s.may ? <State tone="live">Can use</State> : <State tone="quiet">No</State>}
				{link}
			</div>
		</SettingsRow>
	));
}

/** The keys an administrator set for its person: every agent of theirs has
 *  them, and stopping it doesn't change that. */
function PersonsKeys({ agent }: { agent: AccessAgent }) {
	const overview = useQuery({
		queryKey: ['settings', 'access', 'overview'],
		queryFn: accessOverview,
		staleTime: 15_000,
		retry: false,
	});
	const facts = overview.data && 'server' in overview.data ? overview.data : null;
	const names = facts?.keys
		.filter((k) => k.reach === 'account' && k.personId === agent.person_id)
		.map((k) => k.name);
	// A page that only repeats this isn't stopped by it.
	if (!names || names.length === 0) return null;
	return (
		<SettingsRow
			label={`Keys set for ${whose(agent)} on the server`}
			desc={
				<>
					<span className="block font-mono text-foreground">{names.join(', ')}</span>
					Every agent and terminal of {agent.mine ? 'yours' : 'theirs'} gets these. They can’t be
					taken from one agent alone.
				</>
			}
		/>
	);
}

// ─── what it spends ──────────────────────────────────────────────────────────

function Spends({ agent }: { agent: AccessAgent }) {
	const qc = useQueryClient();
	const spending = useQuery(spendingQueryOptions(null));
	const { data } = spending;
	const body = (): ReactNode => {
		if (!data) {
			return spending.isPending ? (
				<SettingsLoading label="Reading what it spent…" />
			) : (
				<SettingsFailed
					what="Couldn’t read what it spent"
					why={refusal(spending.error).message}
					onRetry={() => void spending.refetch()}
				/>
			);
		}
		const usual = data.defaults.agent_usd;
		const line: SpendLine = data.agents.find((a) => a.id === agent.id) ?? {
			id: agent.id,
			name: agent.name,
			spent_usd: 0,
			unpriced_runs: 0,
			limit_usd: usual,
			limit_source: usual === null ? null : 'default',
			extra_usd: 0,
			state: 'ok',
		};
		const most = allowed(line);
		const row = (button: ReactNode) => (
			<SettingsRow
				label={`${spent(line.spent_usd)}${most === null ? '' : ` of ${amount(most)}`} in ${monthName(data.month, data.month)}`}
				desc={
					<>
						<span className="block">
							{most === null
								? 'It has no limit of its own.'
								: line.limit_source === 'default'
									? 'The usual limit for each agent.'
									: 'Its own limit.'}{' '}
							{data.can_manage ? '' : 'The owner sets it.'}
						</span>
						{line.unpriced_runs > 0 && (
							<span className="block">Not in this figure: {runsNotKnown(line.unpriced_runs)}.</span>
						)}
					</>
				}
			>
				<div className="flex flex-wrap items-center gap-3">
					{most !== null && (
						<div className="w-28">
							<Bar line={line} />
						</div>
					)}
					<HowClose line={line} />
					{button}
				</div>
			</SettingsRow>
		);
		return data.can_manage && line.limit_source !== 'ended' ? (
			<EditableLimit
				of={{ ...limitOf(line, 'agent', data), name: agent.name }}
				onSaved={() => invalidateSpending(qc)}
			>
				{row}
			</EditableLimit>
		) : (
			row(null)
		);
	};
	return (
		<SettingsCard
			title="Spending"
			anchor="agent-spending"
			aside={
				<Link to="/settings/spending" className={LINK_BUTTON}>
					Open Spending
				</Link>
			}
		>
			{body()}
		</SettingsCard>
	);
}
