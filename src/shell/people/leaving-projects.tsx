// The projects of somebody who left, on their leaving page. Each one goes to
// one new owner, who gets a copy, or stays closed. The server copies, compares
// every file and only then switches; this page says how far it is.
//
// Every button here is a person's to press: an agent can't start this, or
// choose who gets a project.

import { Folder } from 'lucide-react';
import { useState } from 'react';

import { Dialog, DialogContent, DialogDescription } from '@/components/ui/dialog';
import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import {
	accessPeopleHandoverCancel,
	accessPeopleHandoverKeep,
	accessPeopleHandoverLook,
	accessPeopleHandoverStart,
	type Handover,
	type HandoverProject,
	type PersonName,
	parseAccessError,
} from '@/lib/access/client';
import { personOnly } from '@/lib/person-only';
import { useNow } from '@/lib/use-now';
import { formatBytes } from '@/shell/backup/words';
import { SettingsCard } from '@/shell/settings/section';

import {
	DIALOG,
	DIALOG_BODY,
	DialogFoot,
	DialogHead,
	FIELD_ERROR,
	HINT,
	ListLoading,
	LoadFailed,
	Note,
	notDone,
	PersonRow,
	RadioCards,
	sentence,
} from './parts';
import { count } from './server-people-words';
import { openOwnProject } from './shared-with-you';
import { type Loaded, useLoaded } from './use-loaded';
import { ago } from './when';

/** Nothing is left to decide about it. */
export const isSettled = (p: HandoverProject) => p.state === 'done' || p.state === 'kept';

const listed = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

/** "1.2 MB of 3.0 MB", or that it is still being measured. */
export function copiedWords(p: { copied: number | null; total: number | null }): string {
	return p.total
		? `${formatBytes(p.copied ?? 0)} of ${formatBytes(p.total)}`
		: 'Measuring it first';
}

/** How a project stands, in words. `deleted`: what was theirs is gone. */
export function projectWords(
	p: HandoverProject,
	me: string | undefined,
	now: number,
	deleted = false
): string {
	const to = p.to?.principalId === me ? 'you' : (p.to?.username ?? 'somebody');
	const others = p.people.map((x) => (x.principalId === me ? 'you' : x.username));
	const works =
		others.length > 3 ? count(others.length, 'person', 'people') : listed.format(others);
	switch (p.state) {
		case 'open':
			return [
				...(p.problem ? [`It wasn’t handed over. ${sentence(p.problem)}`] : []),
				...(p.declinedBy ? [`${p.declinedBy} said no to it.`] : []),
				others.length === 0
					? 'Nobody else works in it.'
					: `${works === 'you' ? 'You' : works} worked in it too, and can still read it.`,
			].join(' ');
		case 'kept':
			return deleted
				? 'Had no new owner, and was deleted with their other files.'
				: 'Stays here, closed and unchanged, without a new owner.';
		case 'offered':
			return `Offered to ${to}${p.offeredAt === null ? '' : ` ${ago(p.offeredAt, now)}`}. Nothing is copied until they say yes.`;
		case 'copying':
			return `Being copied to ${to}. ${copiedWords(p)}.`;
		case 'done': {
			const talks = [
				...(p.goingOn ? [`${count(p.goingOn, 'conversation')} can go on there`] : []),
				...(p.readOnly ? [`${count(p.readOnly, 'conversation')} can only be read`] : []),
			];
			return [
				`${to === 'you' ? 'Yours' : `${to}’s`} now${p.doneAt === null ? '' : `, since ${ago(p.doneAt, now)}`}. Every file was compared.`,
				...(talks.length > 0 ? [`${listed.format(talks)}.`] : []),
				deleted ? 'The original was deleted.' : 'The original is still here, closed and unchanged.',
			].join(' ');
		}
	}
}

export function LeavingProjects({
	principalId,
	who,
	me,
	list,
	deleted,
}: {
	principalId: string;
	who: string;
	me: string | undefined;
	list: Loaded<Handover>;
	/** What was theirs is gone, so nothing can be decided any more. */
	deleted: boolean;
}) {
	const now = useNow(30_000);
	const [giving, setGiving] = useState<string | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<{ at: string; text: string } | null>(null);
	const got = list.data;
	const projects = got?.projects ?? [];
	const left = projects.filter((p) => !isSettled(p)).length;
	const off = busy !== null || list.error !== null;
	const chosen = projects.find((p) => p.projectId === giving);

	/** `true` when it worked. */
	const change = async (p: HandoverProject, act: () => Promise<Handover>, still: string) => {
		setBusy(p.projectId);
		setError(null);
		try {
			const next = await act();
			list.patch(() => next);
			return true;
		} catch (e) {
			setError({ at: p.projectId, text: notDone(still, parseAccessError(e)) });
			void list.reload();
			return false;
		} finally {
			setBusy(null);
		}
	};
	const keep = (p: HandoverProject, on: boolean) =>
		void change(
			p,
			() => accessPeopleHandoverKeep(principalId, p.projectId, on),
			'Nothing was changed.'
		);
	const stop = (p: HandoverProject, still: string) =>
		void change(p, () => accessPeopleHandoverCancel(principalId, p.projectId), still);

	const buttons = (p: HandoverProject) => {
		switch (p.state) {
			case 'open':
				return (
					<>
						<PanelButton
							{...personOnly}
							kind="quiet"
							disabled={off}
							aria-label={`${p.name}: keep it, but closed`}
							onClick={() => keep(p, true)}
						>
							Keep, but closed
						</PanelButton>
						<PanelButton
							{...personOnly}
							kind="outline"
							disabled={off}
							aria-label={`${p.name}: choose a new owner`}
							onClick={() => {
								setError(null);
								setGiving(p.projectId);
							}}
						>
							New owner…
						</PanelButton>
					</>
				);
			case 'kept':
				return deleted ? null : (
					<PanelButton
						{...personOnly}
						kind="quiet"
						disabled={off}
						aria-label={`${p.name}: undo`}
						onClick={() => keep(p, false)}
					>
						Undo
					</PanelButton>
				);
			case 'offered':
				return (
					<PanelButton
						{...personOnly}
						kind="quiet"
						disabled={off}
						aria-label={`${p.name}: take the offer back`}
						onClick={() => stop(p, 'It’s still offered.')}
					>
						Take it back
					</PanelButton>
				);
			case 'copying':
				return (
					<PanelButton
						{...personOnly}
						kind="quiet"
						disabled={off}
						aria-label={`${p.name}: stop copying`}
						onClick={() => stop(p, 'It’s still being copied.')}
					>
						Stop
					</PanelButton>
				);
			case 'done':
				return (
					p.toProject &&
					p.to?.principalId === me && (
						<PanelButton
							kind="outline"
							aria-label={`Open ${p.name}`}
							onClick={() => void openOwnProject(p.toProject!)}
						>
							Open
						</PanelButton>
					)
				);
		}
	};

	return (
		<>
			<SettingsCard
				title="Projects"
				aside={projects.length > 0 && (left === 0 ? 'All settled' : `${left} left`)}
				desc={`Give each one to somebody who goes on with it. They get a copy, and the original stays as it is.`}
				flush={!got}
			>
				<LoadFailed what={`${who}’s projects`} list={list} />
				{!got && !list.error && <ListLoading what={`${who}’s projects`} slow={list.slow} />}
				{got && projects.length === 0 && got.known && (
					<p className="m-0 px-4 py-3 text-[13px] text-muted-foreground">{who} had no projects.</p>
				)}
				{projects.map((p) => (
					<PersonRow
						key={p.projectId}
						data-leaving-project={p.state}
						mark={<Folder aria-hidden className="h-4 w-4 text-muted-foreground" />}
						title={p.name}
						action={buttons(p)}
					>
						{projectWords(p, me, now, deleted)}
						{error?.at === p.projectId && giving === null && (
							<p role="alert" className={FIELD_ERROR}>
								{error.text}
							</p>
						)}
					</PersonRow>
				))}
				{got && !got.known && (
					<p data-leaving-unknown="" className="m-0 px-4 py-3 text-[13px] text-foreground">
						{who}’s own list of projects couldn’t be read just now, so some may be missing here.
					</p>
				)}
				{got && (
					<p className="m-0 px-4 py-3 text-xs leading-relaxed text-muted-foreground">
						Scheduled agents belong to {who}, not to a project, so they can’t be given to anybody.
						They stay off. A repository in {who}’s own GitHub account has to be moved there, by
						them.
					</p>
				)}
			</SettingsCard>
			{chosen && got && (
				<NewOwner
					key={chosen.projectId}
					principalId={principalId}
					who={who}
					me={me}
					project={chosen}
					candidates={got.candidates}
					busy={busy !== null}
					error={error?.at === chosen.projectId ? error.text : null}
					onClose={() => {
						setError(null);
						setGiving(null);
					}}
					onGive={async (to) => {
						const done = await change(
							chosen,
							() => accessPeopleHandoverStart(principalId, chosen.projectId, to),
							'Nothing was handed over.'
						);
						if (done) setGiving(null);
					}}
				/>
			)}
		</>
	);
}

/** You first, then whoever works in it already, then the others. */
export function inOrder(candidates: PersonName[], people: PersonName[], me: string | undefined) {
	const works = new Set(people.map((p) => p.principalId));
	const rank = (p: PersonName) => (p.principalId === me ? 0 : works.has(p.principalId) ? 1 : 2);
	return [...candidates]
		.sort((a, b) => rank(a) - rank(b) || a.username.localeCompare(b.username))
		.map((p) => ({
			id: p.principalId,
			label: p.principalId === me ? 'You' : p.username,
			sub: [
				...(works.has(p.principalId)
					? [p.principalId === me ? 'You work in it already.' : 'Works in it already.']
					: []),
				p.principalId === me ? 'Copying starts at once.' : 'They have to say yes first.',
			].join(' '),
		}));
}

/** What a project holds, by size and by name, and who gets it. */
function NewOwner({
	principalId,
	who,
	me,
	project: p,
	candidates,
	busy,
	error,
	onClose,
	onGive,
}: {
	principalId: string;
	who: string;
	me: string | undefined;
	project: HandoverProject;
	candidates: PersonName[];
	busy: boolean;
	error: string | null;
	onClose: () => void;
	onGive: (to: string) => Promise<void>;
}) {
	const look = useLoaded(`look/${principalId}/${p.projectId}`, () =>
		accessPeopleHandoverLook(principalId, p.projectId)
	);
	const [to, setTo] = useState('');
	const options = inOrder(candidates, p.people, me);
	const found = look.data;
	return (
		<Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
			<DialogContent data-state="new-owner" showCloseButton={false} className={DIALOG}>
				<DialogHead title={`A new owner for ${p.name}`} />
				<DialogDescription asChild>
					<div className={cn(DIALOG_BODY, 'pt-2 text-foreground')}>
						<LoadFailed what="what is in it" list={look} />
						{!found && !look.error && <ListLoading what="what is in it" slow={look.slow} />}
						{found && (
							<p className="m-0">
								{count(found.files, 'file')}, {formatBytes(found.bytes)}. They get a copy of all of
								it, with its conversations. Whoever else worked in it keeps the access they had, and
								the original stays here, closed and unchanged.
							</p>
						)}
						{found && found.keyFiles.length > 0 && (
							<Note tone="warn" title="These files may hold keys">
								<ul className="m-0 list-none p-0 pb-1.5">
									{found.keyFiles.map((f) => (
										<li key={f} className="font-mono text-xs text-foreground">
											{f}
										</li>
									))}
								</ul>
								{found.moreKeyFiles && 'And more than fit here. '}
								The new owner will be able to read them. They join your list of keys to replace,
								because {who} knew them too.
							</Note>
						)}
						{found?.wholeGit === false && (
							<Note tone="warn" title="Part of its Git history is kept somewhere else">
								It’s in another folder of {who}’s, which isn’t copied. Git may not work in the copy.
							</Note>
						)}
						<RadioCards
							legend="Who goes on with it?"
							value={to}
							options={options}
							disabled={busy}
							onChange={setTo}
						/>
						<p className={HINT}>
							What the project has cost so far, and what Claude noted about it for {who}, stay
							behind.
						</p>
					</div>
				</DialogDescription>
				{error && (
					<p role="alert" className={cn(FIELD_ERROR, 'px-5 pb-4')}>
						{error}
					</p>
				)}
				<DialogFoot>
					<PanelButton kind="outline" disabled={busy} onClick={onClose}>
						Not now
					</PanelButton>
					<PanelButton
						{...personOnly}
						kind="primary"
						disabled={busy || !found || to === ''}
						onClick={() => void onGive(to)}
					>
						{busy ? 'One moment…' : to !== '' && to === me ? 'Take it over' : 'Offer it'}
					</PanelButton>
				</DialogFoot>
			</DialogContent>
		</Dialog>
	);
}
