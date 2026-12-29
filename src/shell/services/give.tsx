// Giving a person or an agent access to GitHub, changing it, and asking for it.

import { X } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';

import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import { refusal } from '@/lib/ai-accounts';
import { useServiceRepos } from '@/lib/queries/services';
import { endOf, isMore, LEVELS, levelName, NOT_A_REPO, readRepo } from '@/lib/services';
import {
	type ServiceGrant,
	type ServiceLevel,
	type ServiceSubject,
	type Services,
	serviceAsk,
	serviceGive,
} from '@/lib/tauri-cmd';
import { FIELD, FIELD_ERROR, HINT, LABEL, RadioCards } from '@/shell/people/parts';
import { Sheet, swap, Tick, useChange } from '@/shell/people/sheet';

import type { Done } from './key';

/** What the dialog opens with. */
export interface Giving {
	/** Whose access it is. Without one, it is chosen first. */
	to?: ServiceSubject & { name: string };
	/** What they have, or asked for. */
	grant?: ServiceGrant;
	/** The request this answers. */
	askId?: string;
}

const NONE = '';
const key = (s: ServiceSubject) => `${s.scope}:${s.subject_id}`;
const read = (value: string): ServiceSubject | null => {
	const at = value.indexOf(':');
	return at < 0
		? null
		: {
				scope: value.slice(0, at) === 'agent' ? 'agent' : 'person',
				subject_id: value.slice(at + 1),
			};
};

/** The day of `at` as a date field has it. */
export function dateField(at: number): string {
	const d = new Date(at);
	const two = (n: number) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
/** The end of the day that was picked, or `null`. */
export function endOfField(date: string): number | null {
	const [y, m, d] = date.split('-').map(Number);
	return y > 1999 && m && d ? endOf('day', new Date(y, m - 1, d)) : null;
}

/** The person an agent works for, and the most it can have. */
function above(data: Services, to: ServiceSubject | null) {
	if (to?.scope !== 'agent') return null;
	const agent = data.agents.find((a) => a.id === to.subject_id);
	const person = data.people.find((p) => p.id === agent?.person_id);
	if (!agent || !person) return null;
	const grant = data.grants.find((g) => g.scope === 'person' && g.subject_id === person.id);
	return {
		agent: agent.name,
		person: person.name,
		has: person.owner ? ('use' as const) : grant && !grant.ended ? grant.level : null,
	};
}

export function Give({ data, start, onClose, onDone }: Done & { data: Services; start: Giving }) {
	const id = useId();
	const [who, setWho] = useState(start.to ? key(start.to) : NONE);
	const [level, setLevel] = useState<ServiceLevel>(start.grant?.level ?? 'ask');
	const [every, setEvery] = useState(start.grant ? start.grant.repos === null : false);
	const [repos, setRepos] = useState<string[]>(start.grant?.repos ?? []);
	const ends = start.grant?.ends_at ?? null;
	const [until, setUntil] = useState<'none' | 'week' | 'date'>(ends === null ? 'none' : 'date');
	const [date, setDate] = useState(ends === null ? '' : dateField(ends));
	const [askDeletes, setAskDeletes] = useState(start.grant?.ask_before_deleting ?? false);
	const [tried, setTried] = useState(false);
	const had =
		start.to &&
		data.grants.some((g) => !g.ended && key(g) === who) &&
		(start.askId === undefined || who === key(start.to));
	const { busy, error, run } = useChange<Services>(
		onDone,
		had ? 'Their access wasn’t changed.' : 'No access was given.'
	);

	const to = read(who);
	const name =
		start.to?.name ??
		(to?.scope === 'agent'
			? data.agents.find((a) => a.id === to.subject_id)?.name
			: data.people.find((p) => p.id === to?.subject_id)?.name);
	const boss = above(data, to);
	const picked = until === 'date' ? endOfField(date) : null;
	const badDate = until === 'date' && (picked === null || picked < Date.now());
	const noRepo = !every && repos.length === 0;
	const people = data.people.filter((p) => !p.owner);

	return (
		<Sheet
			state="github-give"
			title={had ? `Change what ${name} can do` : 'Give access to GitHub'}
			about={
				had
					? 'This takes the place of what they have now, from the next thing they do. What needed no more asking is asked about again.'
					: 'It works from the next thing they do on GitHub.'
			}
			act={had ? 'Save' : 'Give access'}
			acting={had ? 'Saving…' : 'Giving access…'}
			busy={busy}
			error={error}
			onClose={onClose}
			onSubmit={() => {
				setTried(true);
				if (!to || noRepo || badDate) return;
				void run(
					() =>
						serviceGive(
							to,
							{
								level,
								repos: every ? null : repos,
								ends_at:
									until === 'none' ? null : until === 'week' ? endOf('week', new Date()) : picked,
								ask_before_deleting: level !== 'look' && askDeletes,
							},
							start.askId
						),
					had ? `Changed what ${name} can do.` : `${name} has access.`
				);
			}}
		>
			{start.to ? (
				!had && (
					<p className="m-0">
						<span className="text-muted-foreground">To </span>
						<span className="font-medium">{start.to.name}</span>
						{boss && <span className="text-muted-foreground">, who works for {boss.person}</span>}
					</p>
				)
			) : (
				<div className="flex flex-col gap-1.5">
					<label htmlFor={`${id}-who`} className={LABEL}>
						Who
					</label>
					<select
						id={`${id}-who`}
						value={who}
						disabled={busy}
						aria-invalid={tried && !to}
						aria-describedby={`${id}-who-why`}
						onChange={(e) => setWho(e.target.value)}
						className={FIELD}
					>
						<option value={NONE}>Choose a person or an agent</option>
						{people.length > 0 && (
							<optgroup label="People">
								{people.map((p) => (
									<option key={p.id} value={key({ scope: 'person', subject_id: p.id })}>
										{p.name}
									</option>
								))}
							</optgroup>
						)}
						{data.agents.length > 0 && (
							<optgroup label="Agents">
								{data.agents.map((a) => {
									const owner = data.people.find((p) => p.id === a.person_id)?.name;
									return (
										<option key={a.id} value={key({ scope: 'agent', subject_id: a.id })}>
											{owner ? `${a.name}, works for ${owner}` : a.name}
										</option>
									);
								})}
							</optgroup>
						)}
					</select>
					<p id={`${id}-who-why`} className={tried && !to ? FIELD_ERROR : HINT}>
						{tried && !to
							? 'Choose who gets access.'
							: 'An agent is listed once it has run. Access for a person isn’t passed on to their agents.'}
					</p>
				</div>
			)}
			<RadioCards<ServiceLevel>
				legend="What they can do"
				value={level}
				disabled={busy}
				options={LEVELS}
				onChange={setLevel}
			/>
			{boss && (boss.has === null || isMore(level, boss.has)) && (
				<p role="status" className={HINT}>
					{boss.has === null
						? `${boss.person} has no access to GitHub here, so ${boss.agent} can’t use this until they do.`
						: `${boss.person} has “${levelName(boss.has)}”. An agent never has more than its person, so ${boss.agent} gets that.`}
				</p>
			)}
			<Projects
				every={every}
				repos={repos}
				disabled={busy}
				error={tried && noRepo ? 'Choose at least one project.' : null}
				onEvery={setEvery}
				onRepos={setRepos}
			/>
			<RadioCards<'none' | 'week' | 'date'>
				legend="Until"
				value={until}
				disabled={busy}
				options={[
					{ id: 'none', label: 'No end date', sub: 'Until you end it' },
					{ id: 'week', label: 'End of this week', sub: 'Sunday at midnight' },
					{ id: 'date', label: 'A date', sub: 'To the end of that day' },
				]}
				onChange={setUntil}
			/>
			{until === 'date' && (
				<div className="flex flex-col gap-1.5">
					<label htmlFor={`${id}-date`} className={LABEL}>
						Last day
					</label>
					<input
						id={`${id}-date`}
						type="date"
						value={date}
						min={dateField(Date.now())}
						disabled={busy}
						aria-invalid={tried && badDate}
						aria-describedby={tried && badDate ? `${id}-date-why` : undefined}
						onChange={(e) => setDate(e.target.value)}
						className={FIELD}
					/>
					{tried && badDate && (
						<p id={`${id}-date-why`} role="alert" className={FIELD_ERROR}>
							Choose today or a later day.
						</p>
					)}
				</div>
			)}
			{level !== 'look' && (
				<div className="flex flex-col gap-1">
					<div className="rounded-[var(--radius-md)] border border-[var(--edge)] py-1">
						<Tick
							label="Always ask before deleting for good"
							checked={askDeletes}
							onChange={() => setAskDeletes((on) => !on)}
						/>
					</div>
					<p className={HINT}>
						{level === 'use'
							? 'Off: it can delete branches, files and releases without asking.'
							: 'Also where someone said that a kind of change needs no more asking.'}
					</p>
				</div>
			)}
			<p className={HINT}>
				{name ?? 'Whoever you choose'} never sees the key. Ikenga adds it to what you allow here,
				and keeps a line about each change in the audit log.
			</p>
		</Sheet>
	);
}

/** Which projects: some of them, or every one the key can see. */
function Projects({
	every,
	repos,
	disabled,
	error,
	onEvery,
	onRepos,
}: {
	every: boolean;
	repos: string[];
	disabled: boolean;
	error: string | null;
	onEvery: (every: boolean) => void;
	onRepos: (repos: string[]) => void;
}) {
	const id = useId();
	const known = useServiceRepos(!every);
	const [text, setText] = useState('');
	const [bad, setBad] = useState(false);
	const typed = readRepo(text);
	const find = (typed ?? text).trim().toLowerCase();
	const all = known.data?.repos ?? [];
	const found = all.filter((r) => !repos.includes(r) && r.includes(find));
	const add = () => {
		if (!text.trim()) return;
		// The only one left is the one meant.
		const one = typed ?? (found.length === 1 ? found[0] : null);
		setBad(!one);
		if (!one) return;
		if (!repos.includes(one)) onRepos([...repos, one]);
		setText('');
	};
	let about: ReactNode = 'As owner/name. It has to be one that the key can see.';
	if (known.isLoading) about = 'Asking GitHub which projects there are…';
	else if (known.isError) about = refusal(known.error).message;
	else if (known.data?.more) about = 'There are more than are listed. Write one as owner/name.';
	return (
		<div className="flex flex-col gap-3">
			<RadioCards<'some' | 'every'>
				legend="In"
				value={every ? 'every' : 'some'}
				disabled={disabled}
				options={[
					{ id: 'some', label: 'Only the projects I choose', sub: 'Nothing else on GitHub' },
					{
						id: 'every',
						label: 'Every project',
						sub: 'All that the key can see, also new ones',
					},
				]}
				onChange={(v) => onEvery(v === 'every')}
			/>
			{!every && (
				<div className="flex flex-col gap-1.5">
					{repos.length > 0 && (
						<ul aria-label="Chosen projects" className="m-0 flex list-none flex-wrap gap-1.5 p-0">
							{repos.map((r) => (
								<li
									key={r}
									className="flex min-w-0 items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--edge)] bg-[var(--bg-sunken)] py-0.5 pr-0.5 pl-2 text-xs"
								>
									<span className="min-w-0 [overflow-wrap:anywhere]">{r}</span>
									<button
										type="button"
										disabled={disabled}
										aria-label={`Take out ${r}`}
										onClick={() => onRepos(swap(repos, r))}
										className="grid h-6 w-6 shrink-0 cursor-pointer place-items-center rounded-[var(--radius-sm)] border-0 bg-transparent text-muted-foreground hover:text-foreground"
									>
										<X aria-hidden className="h-3.5 w-3.5" />
									</button>
								</li>
							))}
						</ul>
					)}
					<label htmlFor={`${id}-repo`} className={LABEL}>
						Find or add a project
					</label>
					<div className="flex gap-2">
						<input
							id={`${id}-repo`}
							value={text}
							autoComplete="off"
							autoCapitalize="none"
							spellCheck={false}
							placeholder="owner/name"
							disabled={disabled}
							aria-invalid={bad || error !== null}
							aria-describedby={`${id}-about`}
							onChange={(e) => {
								setText(e.target.value);
								setBad(false);
							}}
							onKeyDown={(e) => {
								if (e.key !== 'Enter') return;
								// Adds the project; it doesn't give access yet.
								e.preventDefault();
								add();
							}}
							className={FIELD}
						/>
						<PanelButton kind="outline" disabled={disabled || !text.trim()} onClick={add}>
							Add
						</PanelButton>
					</div>
					<p id={`${id}-about`} className={bad || error ? FIELD_ERROR : HINT}>
						{bad ? NOT_A_REPO : (error ?? about)}
					</p>
					{found.length > 0 && (
						<fieldset
							disabled={disabled}
							aria-label="Projects on GitHub"
							className="m-0 max-h-48 min-w-0 overflow-y-auto rounded-[var(--radius-md)] border border-[var(--edge)] p-0 py-1"
						>
							{found.slice(0, 50).map((r) => (
								<Tick
									key={r}
									label={r}
									checked={false}
									onChange={() => {
										onRepos([...repos, r]);
										setBad(false);
									}}
								/>
							))}
							{found.length > 50 && (
								<p className={cn(HINT, 'px-3 py-1')}>
									And {found.length - 50} more. Type part of a name to find one.
								</p>
							)}
						</fieldset>
					)}
				</div>
			)}
		</div>
	);
}

/** Somebody asks the owner for more. */
export function AskFor({ data, onClose, onDone }: Done & { data: Services }) {
	const id = useId();
	const [repo, setRepo] = useState('');
	const [level, setLevel] = useState<ServiceLevel>(data.me ? 'use' : 'ask');
	const [reason, setReason] = useState('');
	const [tried, setTried] = useState(false);
	const { busy, error, run } = useChange<Services>(onDone, 'The owner wasn’t asked.');
	const one = readRepo(repo);
	return (
		<Sheet
			state="github-ask"
			title="Ask for access to GitHub"
			about="The owner sees what you ask for and why, and answers."
			act="Ask"
			acting="Asking…"
			busy={busy}
			error={error}
			onClose={onClose}
			onSubmit={() => {
				setTried(true);
				if (one && reason.trim())
					void run(() => serviceAsk(one, level, reason.trim()), 'The owner is asked.');
			}}
		>
			<div className="flex flex-col gap-1.5">
				<label htmlFor={`${id}-repo`} className={LABEL}>
					Project on GitHub
				</label>
				<input
					id={`${id}-repo`}
					value={repo}
					autoComplete="off"
					autoCapitalize="none"
					spellCheck={false}
					placeholder="owner/name"
					disabled={busy}
					aria-invalid={tried && !one}
					aria-describedby={`${id}-repo-why`}
					onChange={(e) => setRepo(e.target.value)}
					className={FIELD}
				/>
				<p id={`${id}-repo-why`} className={tried && !one ? FIELD_ERROR : HINT}>
					{tried && !one ? NOT_A_REPO : 'As owner/name, or its address.'}
				</p>
			</div>
			<RadioCards<ServiceLevel>
				legend="What you’d like to do"
				value={level}
				disabled={busy}
				options={LEVELS}
				onChange={setLevel}
			/>
			<div className="flex flex-col gap-1.5">
				<label htmlFor={`${id}-reason`} className={LABEL}>
					What it’s for
				</label>
				<textarea
					id={`${id}-reason`}
					value={reason}
					rows={3}
					maxLength={500}
					disabled={busy}
					aria-invalid={tried && !reason.trim()}
					aria-describedby={tried && !reason.trim() ? `${id}-reason-why` : undefined}
					onChange={(e) => setReason(e.target.value)}
					className={cn(FIELD, 'h-auto resize-y py-2')}
				/>
				{tried && !reason.trim() && (
					<p id={`${id}-reason-why`} role="alert" className={FIELD_ERROR}>
						Say what it’s for, so the owner can decide.
					</p>
				)}
			</div>
		</Sheet>
	);
}
