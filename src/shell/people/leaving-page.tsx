// Somebody whose access has ended: what Ikenga did, and what is left for the
// owner, over as many days as it takes. Opened from their row in People
// (`?leaving=`). The server keeps the answers, and checks who gives them.
//
// Every button here is a person's to press: an agent can't say a key was
// replaced.

import { Link } from '@tanstack/react-router';
import { ChevronLeft } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';

import { Field } from '@/components/ui/outside-page';
import { PanelButton } from '@/components/ui/panel-button';
import {
	accessPeopleFiles,
	accessPeopleHandover,
	accessPeopleLeaving,
	accessPeopleLeavingAdd,
	accessPeopleLeavingAnswer,
	accessPeopleLeavingRemove,
	type Handover,
	type KeptFiles,
	type LeavingAnswer,
	type LeavingItem,
	type LeavingPerson,
	parseAccessError,
	type ServerPerson,
} from '@/lib/access/client';
import { personOnly } from '@/lib/person-only';
import { useNow } from '@/lib/use-now';
import { SettingsBody, SettingsCard } from '@/shell/settings/section';

import { D05_FOCUS } from './focus';
import { filesLeft, LeavingFiles } from './leaving-files';
import { isSettled, LeavingProjects } from './leaving-projects';
import { FIELD_ERROR, HINT, ListLoading, LoadFailed, Note, notDone, PersonRow } from './parts';
import { removedWords } from './removed-words';
import { count, notFinished, readersLine } from './server-people-words';
import { type Loaded, useLoaded } from './use-loaded';
import { ago } from './when';

const SERVICES: Readonly<Record<string, { name: string; what: string }>> = {
	github: { name: 'GitHub', what: 'Remove them from your organization and its repositories.' },
	claude: { name: 'Claude', what: 'Take back their seat in your team, and in the Console.' },
	openai: { name: 'OpenAI', what: 'Remove them from your organization and its projects.' },
	openrouter: { name: 'OpenRouter', what: 'Remove them from your organization.' },
};

const isKey = (i: LeavingItem) =>
	i.kind === 'everyone' || i.kind === 'account' || i.kind === 'file';
/** What the two answers are called on their buttons, and the second one after. */
const ANSWERS: Readonly<Record<LeavingItem['kind'], [done: string, not: string, kept: string]>> = {
	everyone: ['Replaced', 'Keep it', 'Kept as it is'],
	account: ['Ended', 'Keep it', 'Kept as it is'],
	file: ['Replaced', 'No key in it', 'No key in it'],
	service: ['Removed', 'Wasn’t there', 'Wasn’t there'],
	own: ['Removed', 'Wasn’t there', 'Wasn’t there'],
};
const idOf = (i: LeavingItem) => `${i.kind}/${i.name}`;

/** What an item is called, and what there is to do about it. */
function words(
	i: LeavingItem,
	{ username: who, keysRemoved }: ServerPerson
): { name: string; what: string } {
	switch (i.kind) {
		case 'everyone':
			return {
				name: i.name,
				what: `Set for everyone here, so ${who} could have read it. Make a new one where it came from, put it on the server, and then end the old one.`,
			};
		case 'account':
			return {
				name: i.name,
				what: `Was set for ${who}’s account. ${keysRemoved ? 'It’s off this server, but it' : 'It'} works until you end it where it came from.`,
			};
		case 'file':
			return {
				name: i.name,
				what: `May hold a key that ${who} knew, and went to the new owner with the project. Make new keys for what is in it, and end the old ones.`,
			};
		case 'service':
			return SERVICES[i.name] ?? { name: i.name, what: 'Remove them there.' };
		default:
			return { name: i.name, what: 'You added this. Remove them there.' };
	}
}

/** What the ending did, one line for each thing that is known to be done. */
export function doneLines(p: ServerPerson): string[] {
	const removed = removedWords(p.removed);
	const readers = readersLine(p, 'can');
	return [
		`${p.username} is signed out everywhere, and their password no longer works.`,
		...(p.workStopped ? ['Everything running for them has stopped.'] : []),
		...(p.keysRemoved
			? [
					removed
						? `Removed ${removed} from this server. Nobody inherits them.`
						: 'They had no keys or AI sign-ins of their own on this server.',
				]
			: []),
		...(p.agentsOff && p.agents > 0
			? [`Switched off ${count(p.agents, 'scheduled agent')}. They stay off.`]
			: []),
		...(p.pausedLinks > 0
			? [`Paused ${count(p.pausedLinks, 'outside link')}. Nobody can open a file with one.`]
			: []),
		...(readers ? [`${readers}. Nobody can change anything there.`] : []),
	];
}

export function LeavingPage({ principalId, me }: { principalId: string; me?: string }) {
	const read = useLoaded(`leaving/${principalId}`, () => accessPeopleLeaving(principalId));
	const got = read.data;
	const [copying, setCopying] = useState(false);
	const projects = useLoaded(
		got ? `handover/${principalId}` : null,
		() => accessPeopleHandover(principalId),
		copying ? 1_500 : 60_000
	);
	const now = projects.data?.projects;
	const moving = now?.some((p) => p.state === 'copying') ?? false;
	useEffect(() => setCopying(moving), [moving]);
	// A project that has moved can put files on the list of keys.
	const moved = now?.filter((p) => p.state === 'done').length ?? 0;
	const { reload } = read;
	useEffect(() => {
		if (moved > 0) void reload();
	}, [moved, reload]);
	const [deleting, setDeleting] = useState(false);
	const files = useLoaded(
		got?.list ? `files/${principalId}` : null,
		() => accessPeopleFiles(principalId),
		deleting ? 1_500 : 60_000
	);
	const f = files.data;
	const going = f !== null && f.deletingAt !== null && f.deletedAt === null && f.problem === null;
	useEffect(() => setDeleting(going), [going]);
	const gone = !got && read.error?.code === 'conflict';
	return (
		<div data-state="leaving" className={D05_FOCUS}>
			<SettingsBody className="pt-6">
				<Link
					to="/settings/members"
					className="inline-flex items-center gap-1.5 self-start text-[13px] text-muted-foreground hover:text-foreground"
				>
					<ChevronLeft aria-hidden className="h-4 w-4" />
					People
				</Link>
				{gone ? (
					<Note tone="info" title="There’s nothing left to do here">
						This person’s access hasn’t ended, or they are back.
					</Note>
				) : (
					<LoadFailed what="what is left to do" list={read} />
				)}
				{!got && !read.error && <ListLoading what="what is left to do" slow={read.slow} />}
				{got && (
					<Leaving
						got={got}
						stale={read.error !== null}
						projects={projects}
						files={files}
						me={me}
						onChanged={(next) => read.patch(() => next)}
						onReload={() => void read.reload()}
					/>
				)}
			</SettingsBody>
		</div>
	);
}

function Leaving({
	got: { person: p, list },
	stale,
	projects,
	files,
	me,
	onChanged,
	onReload,
}: {
	got: LeavingPerson;
	stale: boolean;
	projects: Loaded<Handover>;
	files: Loaded<KeptFiles>;
	me: string | undefined;
	onChanged: (next: LeavingPerson) => void;
	onReload: () => void;
}) {
	const now = useNow(30_000);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<{ at: string; text: string } | null>(null);
	const who = p.username;
	const items = list?.items ?? [];
	const keys = items.filter(isKey);
	const places = items.filter((i) => !isKey(i));
	const left = (of: LeavingItem[]) => {
		const n = of.filter((i) => i.answer === null).length;
		return n === 0 ? 'All settled' : `${n} left`;
	};
	const open = items.filter((i) => i.answer === null).length;
	// Until the rest is read, the server's own count says how many are left.
	const all =
		projects.data && files.data
			? open +
				projects.data.projects.filter((x) => !isSettled(x)).length +
				(filesLeft(files.data) ? 1 : 0)
			: Math.max(open, p.leaving?.left ?? 0);
	const deleted = p.filesDeleted || (files.data !== null && files.data.deletingAt !== null);
	const unfinished = notFinished(p);

	/** `true` when it worked. */
	const change = async (at: string, act: () => Promise<LeavingPerson>, still: string) => {
		setBusy(at);
		setError(null);
		try {
			onChanged(await act());
			return true;
		} catch (e) {
			setError({ at, text: notDone(still, parseAccessError(e)) });
			onReload();
			return false;
		} finally {
			setBusy(null);
		}
	};
	const rows = (of: LeavingItem[]) =>
		of.map((i) => (
			<ItemRow
				key={idOf(i)}
				item={i}
				person={p}
				now={now}
				off={busy !== null || stale}
				error={error?.at === idOf(i) ? error.text : null}
				onAnswer={(answer) =>
					void change(
						idOf(i),
						() => accessPeopleLeavingAnswer(p.principalId, i.kind, i.name, answer),
						'Nothing was changed.'
					)
				}
				onRemove={() =>
					void change(
						idOf(i),
						() => accessPeopleLeavingRemove(p.principalId, i.name),
						`${i.name} is still on the list.`
					)
				}
			/>
		));

	return (
		<>
			<div>
				<h1
					className="m-0 text-2xl font-semibold tracking-tight text-foreground [overflow-wrap:anywhere]"
					style={{ fontFamily: 'var(--font-display)' }}
				>
					{who} is leaving
				</h1>
				<p role="status" className="m-0 max-w-[65ch] pt-1 text-[13px] text-muted-foreground">
					{p.endedAt !== null && `Access ended ${ago(p.endedAt, now)}. `}
					{list === null
						? 'There is no list for this one.'
						: all === 0
							? 'Everything on this list is settled.'
							: `${count(all, 'thing is', 'things are')} left for you, in any order, over as many days as you like.`}
				</p>
			</div>
			{unfinished.length > 0 && (
				<Note tone="warn" title={`Ending ${who}’s access isn’t finished`}>
					{unfinished.join(' ')} Go back to People and try again.
				</Note>
			)}
			<SettingsCard title="Done by Ikenga">
				<ul className="m-0 flex list-none flex-col gap-1.5 px-4 py-3 text-[13px] text-foreground">
					{doneLines(p).map((l) => (
						<li key={l} className="[overflow-wrap:anywhere]">
							{l}
						</li>
					))}
				</ul>
			</SettingsCard>
			{list && (
				<>
					<SettingsCard
						title="Keys to replace"
						aside={keys.length > 0 && left(keys)}
						desc={`Ending ${who}’s access doesn’t change a key they have already seen. AI keys come first, because somebody can spend with them.`}
					>
						{keys.length === 0 && (
							<p className="m-0 px-4 py-3 text-[13px] text-muted-foreground">
								{list.keysKnown
									? `No key was set for everyone or for ${who}’s account.`
									: 'No key was set for everyone.'}
							</p>
						)}
						{rows(keys)}
						{!list.keysKnown && (
							<p data-leaving-unknown="" className="m-0 px-4 py-3 text-[13px] text-foreground">
								The keys set for {who}’s account couldn’t be read, so some may be missing here.
								Whoever runs the server can look.
							</p>
						)}
						<p className="m-0 px-4 py-3 text-xs leading-relaxed text-muted-foreground">
							Ikenga can’t find keys written inside files or projects. If {who} worked with one,
							replace it as well.
						</p>
					</SettingsCard>
					<SettingsCard
						title="Places outside Ikenga"
						aside={left(places)}
						desc="Ikenga can’t remove anybody there. Say so here once you have."
					>
						{rows(places)}
						<AddPlace
							busy={busy === 'add'}
							off={busy !== null || stale}
							error={error?.at === 'add' ? error.text : undefined}
							onAdd={(name) =>
								change(
									'add',
									() => accessPeopleLeavingAdd(p.principalId, name),
									`${name} isn’t on the list.`
								)
							}
						/>
					</SettingsCard>
					<LeavingProjects
						principalId={p.principalId}
						who={who}
						me={me}
						list={projects}
						deleted={deleted}
					/>
					<LeavingFiles
						principalId={p.principalId}
						who={who}
						files={files}
						projects={projects}
						onChanged={() => {
							onReload();
							void projects.reload();
						}}
					/>
				</>
			)}
			{deleted ? (
				<Note tone="info" title="What Ikenga can’t delete">
					Copies on {who}’s own computer, and in backups from before, are out of Ikenga’s reach.
					Projects that have a new owner stay with them.
				</Note>
			) : (
				<Note tone="info" title={`Nothing of ${who}’s was deleted`}>
					Their projects, conversations and other files are still on this server, also after a
					project has a new owner. Copies on {who}’s own computer are out of Ikenga’s reach.
				</Note>
			)}
		</>
	);
}

function ItemRow({
	item: i,
	person,
	now,
	off,
	error,
	onAnswer,
	onRemove,
}: {
	item: LeavingItem;
	person: ServerPerson;
	now: number;
	off: boolean;
	error: string | null;
	onAnswer: (answer: LeavingAnswer | null) => void;
	onRemove: () => void;
}) {
	const { name, what } = words(i, person);
	const key = isKey(i);
	const [done, not, kept] = ANSWERS[i.kind];
	return (
		<PersonRow
			data-leaving-item={i.answer ?? 'open'}
			mark={null}
			title={key ? <span className="font-mono text-xs">{name}</span> : name}
			action={
				i.answer === null ? (
					<>
						{i.kind === 'own' && (
							<PanelButton
								{...personOnly}
								kind="quiet"
								disabled={off}
								aria-label={`Take ${name} off the list`}
								onClick={onRemove}
							>
								Take off
							</PanelButton>
						)}
						<PanelButton
							{...personOnly}
							kind="quiet"
							disabled={off}
							aria-label={`${name}: ${not.toLowerCase()}`}
							onClick={() => onAnswer('not_needed')}
						>
							{not}
						</PanelButton>
						<PanelButton
							{...personOnly}
							kind="outline"
							disabled={off}
							aria-label={`${name}: ${done.toLowerCase()}`}
							onClick={() => onAnswer('done')}
						>
							{done}
						</PanelButton>
					</>
				) : (
					<PanelButton
						{...personOnly}
						kind="quiet"
						disabled={off}
						aria-label={`${name}: undo`}
						onClick={() => onAnswer(null)}
					>
						Undo
					</PanelButton>
				)
			}
		>
			{i.answer === null
				? what
				: `${i.answer === 'done' ? done : kept}${i.answeredBy ? `, says ${i.answeredBy}` : ''}${i.answeredAt === null ? '' : `, ${ago(i.answeredAt, now)}`}.`}
			{error && (
				<p role="alert" className={FIELD_ERROR}>
					{error}
				</p>
			)}
		</PersonRow>
	);
}

function AddPlace({
	busy,
	off,
	error,
	onAdd,
}: {
	busy: boolean;
	off: boolean;
	error: string | undefined;
	onAdd: (name: string) => Promise<boolean>;
}) {
	const [name, setName] = useState('');
	const go = async (e: FormEvent) => {
		e.preventDefault();
		if (name.trim() && (await onAdd(name.trim()))) setName('');
	};
	return (
		<form onSubmit={(e) => void go(e)} className="flex flex-col gap-2 px-4 py-3">
			<div className="flex flex-wrap items-end gap-2">
				<div className="min-w-0 flex-1 basis-56">
					<Field
						label="Another place"
						value={name}
						maxLength={80}
						disabled={busy}
						placeholder="Figma, the office door"
						problem={error}
						onChange={(e) => setName(e.target.value)}
					/>
				</div>
				<PanelButton
					{...personOnly}
					type="submit"
					kind="outline"
					disabled={off || name.trim() === ''}
				>
					{busy ? 'Adding…' : 'Add'}
				</PanelButton>
			</div>
			<p className={HINT}>It’s on the list for the next person who leaves, too.</p>
		</form>
	);
}
