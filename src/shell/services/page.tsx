// Settings › Access › GitHub: the key, who can use it, what needs no more
// asking, and the requests that wait.
//
// - Only a server that people sign in to has it (`available`).
// - The owner sees everybody and changes things (`can_manage`). Anyone else
//   sees their own access, their agents' and their own requests.

import { Link } from '@tanstack/react-router';
import { ArrowLeft } from 'lucide-react';
import { type MouseEvent, type ReactNode, useId, useRef, useState } from 'react';

import { ServiceAnswer } from '@/components/services/answer';
import { PanelButton } from '@/components/ui/panel-button';
import { refusal } from '@/lib/ai-accounts';
import { personOnly } from '@/lib/person-only';
import { keepServices, useServices } from '@/lib/queries/services';
import {
	askTitle,
	cameOfIt,
	day,
	grantWords,
	isMore,
	keyTrouble,
	levelName,
	placeName,
} from '@/lib/services';
import {
	type ServiceAlways,
	type ServiceAsk,
	type ServiceGranted,
	type ServiceKey,
	type Services,
	serviceEnd,
} from '@/lib/tauri-cmd';
import { CARD } from '@/shell/home/section';
import {
	CELL,
	CELL_ACT,
	CELL_QUIET,
	ConfirmDialog,
	EmptyCard,
	FIELD_ERROR,
	LINK_BUTTON,
	Note,
	ROW,
	Table,
} from '@/shell/people/parts';
import { useChange } from '@/shell/people/sheet';
import { ago, until } from '@/shell/people/when';
import {
	SettingsBody,
	SettingsCard,
	SettingsFailed,
	SettingsLoading,
	SettingsRow,
	State,
} from '@/shell/settings/section';

import { AskFor, Give, type Giving } from './give';
import { Disconnect, PasteKey } from './key';

type Open =
	| { is: 'connect' }
	| { is: 'replace'; last4: string }
	| { is: 'disconnect' }
	| { is: 'ask' }
	| { is: 'give'; start: Giving }
	| { is: 'end'; grant: ServiceGranted };
/** Opens a dialog; closing it gives the focus back to what was pressed. */
export type Opener = (what: Open) => (e: MouseEvent<HTMLElement>) => void;

export function GithubPage() {
	const services = useServices();
	const [said, setSaid] = useState('');
	const [open, setOpen] = useState<Open | null>(null);
	const from = useRef<HTMLElement | null>(null);
	const root = useRef<HTMLDivElement>(null);
	const data = services.data ?? null;

	const close = () => {
		setOpen(null);
		requestAnimationFrame(() => {
			const to = from.current?.isConnected
				? from.current
				: root.current?.querySelector<HTMLElement>('h2');
			to?.focus();
		});
	};
	const done = (next: Services, words: string) => {
		keepServices(next);
		setSaid(words);
		close();
	};
	const opener: Opener = (what) => (e) => {
		from.current = e.currentTarget;
		setSaid('');
		setOpen(what);
	};
	const dialog = { onClose: close, onDone: done };

	return (
		<div
			ref={root}
			data-github={data ? 'ready' : services.isPending ? 'loading' : 'failed'}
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
					<h2
						tabIndex={-1}
						className="m-0 text-xl font-semibold text-foreground outline-none"
						style={{ fontFamily: 'var(--font-display)' }}
					>
						GitHub
					</h2>
				</div>
				{services.isError && data && (
					<Note tone="failed" title="Couldn’t refresh this. It may be out of date.">
						{refusal(services.error).message}
					</Note>
				)}
				{services.isPending ? (
					<div className={CARD}>
						<SettingsLoading label="Reading who can use GitHub…" />
					</div>
				) : !data ? (
					<div className={CARD}>
						<SettingsFailed
							what="Couldn’t read who can use GitHub"
							why={refusal(services.error).message}
							onRetry={() => void services.refetch()}
						/>
					</div>
				) : !data.available ? (
					<Note tone="info" title="This needs a server people sign in to">
						On an Ikenga server with accounts, the owner connects GitHub once and gives each person
						and agent only what they need. Here, your agents use GitHub as you do.
					</Note>
				) : (
					<>
						{data.can_manage ? (
							<TheKey k={data.key} opener={opener} />
						) : (
							<Mine data={data} opener={opener} />
						)}
						<Requests data={data} opener={opener} />
						{(data.key || data.grants.length > 0) && <Who data={data} opener={opener} />}
						{data.always.length > 0 && <NoMoreAsking data={data} onDone={done} />}
						<HowItWorks owner={data.can_manage} />
					</>
				)}
			</SettingsBody>
			{open?.is === 'connect' && <PasteKey last4={null} {...dialog} />}
			{open?.is === 'replace' && <PasteKey last4={open.last4} {...dialog} />}
			{open?.is === 'disconnect' && <Disconnect {...dialog} />}
			{open?.is === 'ask' && data && <AskFor data={data} {...dialog} />}
			{open?.is === 'give' && data && <Give data={data} start={open.start} {...dialog} />}
			{open?.is === 'end' && <End grant={open.grant} {...dialog} />}
		</div>
	);
}

// ─── the key ─────────────────────────────────────────────────────────────────

const STATE: Record<ServiceKey['state'], ReactNode> = {
	working: <State tone="live">Works</State>,
	refused: <State tone="failed">Turned down</State>,
	unreachable: <State tone="needs">Couldn’t reach GitHub</State>,
};

function Trouble({ k, owner }: { k: ServiceKey; owner: boolean }) {
	const trouble = keyTrouble(k.state, owner);
	return (
		trouble && (
			<Note tone={k.state === 'refused' ? 'failed' : 'warn'}>
				{trouble} Seen {ago(k.state_at, Date.now())}.
			</Note>
		)
	);
}

function TheKey({ k, opener }: { k: ServiceKey | null; opener: Opener }) {
	if (!k) {
		return (
			<SettingsCard flush title="Key" anchor="github-key">
				<EmptyCard
					title="GitHub isn’t connected yet"
					action={
						<PanelButton kind="primary" onClick={opener({ is: 'connect' })}>
							Connect GitHub
						</PanelButton>
					}
				>
					Connect it once with one key. Then you choose who can use it, person by person and agent
					by agent, and nobody sees the key.
				</EmptyCard>
			</SettingsCard>
		);
	}
	const now = Date.now();
	const last4 = k.last4 ?? '';
	return (
		<SettingsCard title="Key" anchor="github-key">
			<div className="flex flex-col gap-3 px-4 py-3.5" data-github-key={k.state}>
				<div className="flex flex-wrap items-center gap-x-6 gap-y-2">
					<div className="min-w-0 flex-1 basis-64">
						<p className="m-0 text-[13px] font-medium text-foreground [overflow-wrap:anywhere]">
							Belongs to {k.account} on GitHub
						</p>
						<p className="m-0 pt-0.5 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
							Ends in <span className="font-mono text-foreground">{last4}</span>.
							{k.added_at !== undefined &&
								` Added ${ago(k.added_at, now)}${k.added_by ? ` by ${k.added_by}` : ''}.`}
							{k.tested_at !== undefined && ` Tested ${ago(k.tested_at, now)}.`}
						</p>
					</div>
					{STATE[k.state]}
				</div>
				<Trouble k={k} owner />
				<div className="flex flex-wrap items-center gap-2 pt-1">
					<PanelButton kind="outline" onClick={opener({ is: 'replace', last4 })}>
						Replace the key
					</PanelButton>
					<PanelButton kind="quiet" onClick={opener({ is: 'disconnect' })}>
						Disconnect
					</PanelButton>
				</div>
			</div>
		</SettingsCard>
	);
}

// ─── what somebody who isn't the owner has ───────────────────────────────────

function Mine({ data, opener }: { data: Services; opener: Opener }) {
	const { me, key } = data;
	const waits = data.asks.some(
		(a) => a.kind === 'access' && a.agent_id === null && a.state === 'waiting'
	);
	const ask = (kind: 'primary' | 'outline') =>
		!waits && (
			<PanelButton kind={kind} onClick={opener({ is: 'ask' })}>
				{me ? 'Ask for more' : 'Ask for access'}
			</PanelButton>
		);
	return (
		<SettingsCard flush={!me} title="What you can do" anchor="github-key">
			{!key ? (
				<EmptyCard title="GitHub isn’t connected yet">
					Only the owner of this server can connect it.
				</EmptyCard>
			) : !me ? (
				<EmptyCard title="You have no access to GitHub through Ikenga" action={ask('primary')}>
					Ask the owner for the project you need. Your agents can’t use it either until you have
					access and they do.
				</EmptyCard>
			) : (
				<div className="flex flex-col gap-3 px-4 py-3.5">
					<p className="m-0 text-[13px] text-foreground [overflow-wrap:anywhere]">
						{grantWords(me)}
					</p>
					<Trouble k={key} owner={false} />
					<div>{ask('outline')}</div>
				</div>
			)}
		</SettingsCard>
	);
}

// ─── who can use it ──────────────────────────────────────────────────────────

export const usedWords = ({ week }: ServiceGranted): string => {
	const parts = [
		week.used && `${week.used.toLocaleString()} used`,
		week.asked && `${week.asked.toLocaleString()} asked`,
		week.refused && `${week.refused.toLocaleString()} refused`,
	].filter(Boolean);
	return parts.length ? parts.join(', ') : 'Not used';
};

function Who({ data, opener }: { data: Services; opener: Opener }) {
	const { grants, can_manage: owner } = data;
	const now = Date.now();
	return (
		<SettingsCard
			flush
			title={owner ? 'Who can use it' : 'You and your agents'}
			anchor="github-who"
			desc={
				owner
					? 'You can use all of it yourself. Your agents only have what is given to them here.'
					: undefined
			}
			aside={
				owner &&
				grants.length > 0 && (
					<PanelButton kind="outline" onClick={opener({ is: 'give', start: {} })}>
						Give access
					</PanelButton>
				)
			}
		>
			{grants.length === 0 ? (
				<EmptyCard
					title={owner ? 'Nobody else can use it yet' : 'Nothing yet'}
					action={
						owner && (
							<PanelButton kind="primary" onClick={opener({ is: 'give', start: {} })}>
								Give access
							</PanelButton>
						)
					}
				>
					{owner
						? 'People and agents start with nothing. Give each one what it needs, in the projects it needs it.'
						: 'What you and your agents can do on GitHub shows here once it is given.'}
				</EmptyCard>
			) : (
				<Table
					label={owner ? 'Who can use GitHub' : 'What you and your agents can do on GitHub'}
					columns={[
						'Who',
						'What they can do',
						'Where',
						'Until',
						'Last 7 days',
						...(owner ? ['Change'] : []),
					]}
					buttons={owner}
				>
					{grants.map((g) => (
						<tr key={`${g.scope}:${g.subject_id}`} className={ROW} data-grant={g.subject_id}>
							<th scope="row" className={`${CELL} text-left font-medium`}>
								{g.scope === 'agent' ? (
									<Link
										to="/settings/access"
										search={{ agent: g.subject_id }}
										className="block min-w-28 underline decoration-[var(--edge)] underline-offset-2 hover:decoration-current"
									>
										{g.name}
									</Link>
								) : (
									<span className="block min-w-28">{g.name}</span>
								)}
								<span className="block text-xs font-normal text-muted-foreground">
									{g.scope === 'person' ? 'Person' : `Agent of ${personOf(data, g)}`}
								</span>
							</th>
							{g.ended ? (
								<td className={CELL_QUIET} colSpan={3}>
									<State tone="quiet">Ended{g.ends_at === null ? '' : ` ${day(g.ends_at)}`}</State>
								</td>
							) : (
								<>
									<td className={CELL}>
										<span className="block min-w-24">{levelName(g.level)}</span>
										{g.scope === 'agent' &&
											(g.person_level === null || isMore(g.level, g.person_level)) && (
												<span className="block text-xs text-[var(--achievement-text)]">
													{g.person_level === null
														? `Nothing now: ${personOf(data, g)} has no access`
														: `“${levelName(g.person_level)}” now: ${personOf(data, g)} has no more`}
												</span>
											)}
										{g.ask_before_deleting && g.level === 'use' && (
											<span className="block text-xs text-muted-foreground">
												Asks before deleting for good
											</span>
										)}
									</td>
									<td className={CELL} title={g.repos?.join('\n')}>
										{placeName(g.repos)}
									</td>
									<td className={`${CELL_QUIET} whitespace-nowrap`}>
										{g.ends_at === null ? 'No end date' : until(g.ends_at, now)}
									</td>
								</>
							)}
							<td className={CELL_QUIET}>
								<span className="block min-w-28">{usedWords(g)}</span>
								{g.last_used_at !== null && (
									<span className="block text-xs whitespace-nowrap">
										Last {ago(g.last_used_at, now)}
									</span>
								)}
							</td>
							{owner && (
								<td className={CELL_ACT}>
									<div className="flex justify-end gap-1">
										<PanelButton
											kind="quiet"
											aria-label={
												g.ended ? `Give ${g.name} access again` : `Change what ${g.name} can do`
											}
											onClick={opener({ is: 'give', start: startOf(g) })}
										>
											{g.ended ? 'Give again' : 'Change'}
										</PanelButton>
										{!g.ended && (
											<PanelButton
												kind="quiet"
												aria-label={`End ${g.name}’s access`}
												onClick={opener({ is: 'end', grant: g })}
											>
												End
											</PanelButton>
										)}
									</div>
								</td>
							)}
						</tr>
					))}
				</Table>
			)}
			{owner && grants.length > 0 && (
				<div>
					<Link to="/settings/audit" search={{ kind: 'access' }} className={LINK_BUTTON}>
						See each change in the audit log
					</Link>
				</div>
			)}
		</SettingsCard>
	);
}

const personOf = (data: Services, g: ServiceGranted): string =>
	data.people.find((p) => p.id === g.person_id)?.name ?? (data.can_manage ? 'someone' : 'yours');

export const startOf = (g: ServiceGranted): Giving => ({
	to: { scope: g.scope, subject_id: g.subject_id, name: g.name },
	grant: g.ended
		? undefined
		: {
				level: g.level,
				repos: g.repos,
				ends_at: g.ends_at,
				ask_before_deleting: g.ask_before_deleting,
			},
});

export function End({
	grant,
	onClose,
	onDone,
}: {
	grant: ServiceGranted;
	onClose: () => void;
	onDone: (data: Services, said: string) => void;
}) {
	const { busy, error, run } = useChange<Services>(onDone, 'Their access didn’t end.');
	return (
		<ConfirmDialog
			open
			state="github-end"
			title={`End ${grant.name}’s access to GitHub?`}
			keep="Keep it"
			act="End access"
			acting="Ending…"
			busy={busy}
			error={error}
			byPerson
			onClose={onClose}
			onConfirm={() => void run(() => serviceEnd(grant), `${grant.name} has no access now.`)}
		>
			<p className="m-0">
				It ends at once, also in what is running now. What was already done on GitHub stays.
			</p>
			{grant.scope === 'person' && (
				<p className="m-0 text-muted-foreground">
					Their agents can’t use GitHub either, because an agent never has more than its person.
				</p>
			)}
			<p className="m-0 text-muted-foreground">
				This is about GitHub through Ikenga. A sign-in of their own on GitHub isn’t changed.
			</p>
		</ConfirmDialog>
	);
}

// ─── what needs no more asking ───────────────────────────────────────────────

export function NoMoreAsking({
	data,
	onDone,
}: {
	data: Services;
	onDone: (data: Services, said: string) => void;
}) {
	return (
		<SettingsCard
			title="Goes without asking"
			anchor="github-always"
			desc="Someone answered “Always for this project” to these."
		>
			{data.always.map((a) => (
				<Always key={`${a.subject_id}:${a.repo}:${a.action}`} rule={a} onDone={onDone} />
			))}
		</SettingsCard>
	);
}

function Always({
	rule,
	onDone,
}: {
	rule: ServiceAlways;
	onDone: (data: Services, said: string) => void;
}) {
	const { busy, error, run } = useChange<Services>(onDone, 'It still goes without asking.');
	return (
		<SettingsRow
			label={`${rule.name} can ${rule.words}`}
			desc={
				<>
					In {rule.repo}
					{error && (
						<span role="alert" className={`block ${FIELD_ERROR}`}>
							{error}
						</span>
					)}
				</>
			}
		>
			<PanelButton
				{...personOnly}
				kind="outline"
				disabled={busy}
				aria-label={`Ask again before ${rule.name} can ${rule.words} in ${rule.repo}`}
				onClick={() => void run(() => serviceEnd(rule, rule), 'It asks again from now on.')}
			>
				{busy ? 'Saving…' : 'Ask again'}
			</PanelButton>
		</SettingsRow>
	);
}

// ─── requests ────────────────────────────────────────────────────────────────

const about = (a: ServiceAsk): string =>
	[
		a.repo && `In ${a.repo}`,
		a.agent_id && `works for ${a.person_name}`,
		`asked ${ago(a.asked_at, Date.now())}`,
	]
		.filter(Boolean)
		.join(', ')
		.replace(/^./, (c) => c.toUpperCase());

export function Requests({ data, opener }: { data: Services; opener: Opener }) {
	const waiting = data.asks.filter((a) => a.state === 'waiting');
	const past = data.asks.filter((a) => a.state !== 'waiting');
	if (data.asks.length === 0) return null;
	return (
		<>
			{waiting.length > 0 && (
				<SettingsCard title="Waiting for an answer" anchor="github-asks">
					{waiting.map((a) => (
						<article
							key={a.id}
							tabIndex={-1}
							data-ask={a.id}
							className="flex flex-col gap-2 px-4 py-3.5 outline-none"
						>
							<div>
								<h3 className="m-0 text-[13px] font-semibold text-foreground [overflow-wrap:anywhere]">
									{askTitle(a)}
								</h3>
								<p className="m-0 pt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
									{about(a)}. {`Waits until ${until(a.ends_at, Date.now())}.`}
								</p>
							</div>
							<ServiceAnswer
								requestId={a.id}
								about={askTitle(a)}
								onChange={
									data.can_manage
										? (ask) => {
												const pressed = document.activeElement;
												opener({
													is: 'give',
													start: {
														to: {
															scope: ask.agent_id ? 'agent' : 'person',
															subject_id: ask.agent_id ?? ask.person_id,
															name: ask.agent_name ?? ask.person_name,
														},
														grant: ask.would,
														askId: ask.id,
													},
												})({ currentTarget: pressed } as MouseEvent<HTMLElement>);
											}
										: undefined
								}
							/>
						</article>
					))}
				</SettingsCard>
			)}
			{past.length > 0 && (
				<SettingsCard title="Answered in the last two days" anchor="github-answered">
					{past.map((a) => (
						<SettingsRow
							key={a.id}
							label={askTitle(a)}
							desc={
								<>
									{about(a)}.{' '}
									<span className="text-foreground">
										{cameOfIt(a)}.
										{a.answered_by &&
											a.answered_at !== null &&
											` ${a.answered_by} answered ${ago(a.answered_at, Date.now())}.`}
									</span>
								</>
							}
						/>
					))}
				</SettingsCard>
			)}
		</>
	);
}

function HowItWorks({ owner }: { owner: boolean }) {
	const id = useId();
	return (
		<section
			aria-labelledby={id}
			className="border-t border-border-soft pt-4 text-[13px] leading-relaxed text-muted-foreground"
		>
			<h2 id={id} className="m-0 text-sm font-semibold text-foreground">
				How this works
			</h2>
			<ul className="m-0 flex max-w-[80ch] list-disc flex-col gap-1 pt-1.5 pl-5">
				<li>
					An agent asks Ikenga, and Ikenga asks GitHub with the key. The key never reaches the
					agent, and only goes to api.github.com.
				</li>
				<li>
					An agent never has more than the person it works for. A run without a name asks before
					every change it makes.
				</li>
				<li>
					Issues, pull requests, reviews, checks, releases, branches and files work. Pushing and
					cloning with git, the gh command, and a project’s own settings, secrets and people don’t
					go through here.
				</li>
				<li>
					{owner
						? 'A request nobody answers is dropped after a day. A “no” holds for a day too.'
						: 'The owner answers requests for access. One that nobody answers is dropped after a day.'}
				</li>
			</ul>
		</section>
	);
}
