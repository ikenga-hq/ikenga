// Everyone with an account on this server, for its owner: end somebody's
// access, and bring them back. Not on one computer, and not in a shared
// project. The server checks all of it again.

import { useState } from 'react';

import { Field } from '@/components/ui/outside-page';
import { PanelButton } from '@/components/ui/panel-button';
import {
	accessPeopleEnd,
	accessPeopleList,
	accessPeopleRestore,
	parseAccessError,
	type ServerPerson,
} from '@/lib/access/client';
import { personOnly } from '@/lib/person-only';
import { useNow } from '@/lib/use-now';
import { SettingsCard } from '@/shell/settings/section';

import { MIN_PASSWORD } from './account';
import {
	ConfirmDialog,
	HINT,
	Initial,
	ListLoading,
	LoadFailed,
	Note,
	notDone,
	PersonRow,
	serverName,
} from './parts';
import { removedWords } from './removed-words';
import { useLoaded } from './use-loaded';
import { ago } from './when';

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const listed = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

/** Who goes on reading, and what: "Nkem and ada keep reading the 2 projects
 *  tobi shares". `null` when nothing is shared with anybody. */
export function readersLine(p: ServerPerson, verb: 'keep' | 'can'): string | null {
	const shared = p.sharedProjects.filter((s) => s.people.length > 0);
	if (shared.length === 0) return null;
	const names = [...new Set(shared.flatMap((s) => s.people))];
	const who = names.length > 3 ? count(names.length, 'person', 'people') : listed.format(names);
	const reads = verb === 'can' ? 'can still read' : `keep${names.length === 1 ? 's' : ''} reading`;
	const what = shared.length === 1 ? shared[0].name : `the ${shared.length} projects`;
	return `${who} ${reads} ${what}${shared.length === 1 ? ', which' : ''} ${p.username} shares`;
}

/** What ending does, one line for each thing they have. */
export function whatEnds(p: ServerPerson): { what: string; more: string }[] {
	const name = p.username;
	const lines = [
		{
			what: `${name} is signed out everywhere`,
			more: `In every browser${p.devices > 0 ? `, and on ${count(p.devices, 'paired device')}` : ''}. Their password stops working for good.`,
		},
		{
			what: `Everything running for ${name} stops`,
			more: 'Terminals, conversations and agents. Unsaved work in them can be lost.',
		},
		{
			what: 'Their scheduled agents are switched off',
			more: 'They stay off, also if you bring them back, until somebody turns them on.',
		},
		{
			what: 'Their saved keys and AI sign-ins are removed from the server',
			more: 'They belong to them, so nobody inherits them. Keys that everyone here uses stay.',
		},
		{
			what: `Everything others shared with ${name} ends`,
			more: p.isAdmin
				? 'They’re no longer an owner of this server either. Neither comes back by itself.'
				: 'It doesn’t come back by itself.',
		},
		{
			what: 'Their spending limit counts as zero',
			more: 'Nothing more can be spent for them while their access is off.',
		},
	];
	const [invites, links] = [p.pendingInvites, p.outsideLinks];
	if (invites > 0)
		lines.push({
			what: invites === 1 ? 'Their invite is cancelled' : `Their ${invites} invites are cancelled`,
			more: 'Nobody can join with one any more.',
		});
	if (links > 0)
		lines.push({
			what:
				links === 1 ? 'Their outside link is paused' : `Their ${links} outside links are paused`,
			more: 'Nobody can open a file with one, and they don’t start again by themselves.',
		});
	const readers = readersLine(p, 'keep');
	if (readers)
		lines.push({
			what: readers,
			more: 'Nobody can change anything or run agents there while their access is off.',
		});
	return lines;
}

/** The parts of an ending that weren't seen to happen. */
export function notFinished(p: ServerPerson): string[] {
	if (p.state !== 'ended') return [];
	return [
		...(p.workStopped ? [] : ['Some of their work may still be running.']),
		...(p.keysRemoved
			? []
			: ['Some of their saved keys and AI sign-ins may still be on the server.']),
		...(p.agentsOff ? [] : ['Some of their scheduled agents may still be switched on.']),
	];
}

/** What an ending did, and only that. */
function whatEnded(p: ServerPerson): string {
	const removed = removedWords(p.removed);
	return [
		...(removed ? [`Removed ${removed}.`] : []),
		...(p.agentsOff && p.agents > 0 ? [`Switched off ${count(p.agents, 'scheduled agent')}.`] : []),
		...(p.pausedLinks > 0 ? [`Paused ${count(p.pausedLinks, 'outside link')}.`] : []),
	].join(' ');
}

export function ServerPeople({ may }: { may: boolean }) {
	const list = useLoaded(may ? 'people' : null, accessPeopleList);
	const now = useNow(30_000);
	const [ending, setEnding] = useState<ServerPerson | null>(null);
	const [restoring, setRestoring] = useState<ServerPerson | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [said, setSaid] = useState('');

	const run = async (
		p: ServerPerson,
		change: (id: string) => Promise<ServerPerson>,
		done: (after: ServerPerson) => string,
		still: string
	) => {
		setBusy(p.principalId);
		setError(null);
		setSaid('');
		try {
			const after = await change(p.principalId);
			list.patch((l) => ({
				people: l.people.map((x) => (x.principalId === after.principalId ? after : x)),
			}));
			setEnding(null);
			setRestoring(null);
			setSaid(done(after));
		} catch (e) {
			const err = parseAccessError(e);
			// A fault inside the server says nothing about how far it got.
			setError(notDone(still, err.code === 'internal' ? { ...err, code: null } : err));
		} finally {
			setBusy(null);
			void list.reload();
		}
	};
	const end = (p: ServerPerson) =>
		run(
			p,
			accessPeopleEnd,
			(a) =>
				notFinished(a).length === 0
					? `${a.username} no longer has access. Everything of theirs has stopped, and their saved keys and AI sign-ins are removed from the server.`
					: `${a.username} no longer has access, but not all of it is done. See below their name.`,
			p.state === 'ended'
				? `Ending ${p.username}’s access still isn’t finished.`
				: `${p.username} still has access.`
		);
	const restore = (p: ServerPerson, password: string) =>
		run(
			p,
			(id) => accessPeopleRestore(id, password),
			(a) => `${a.username} has access again, with the new password.`,
			`${p.username} still has no access.`
		);
	const off = busy !== null || list.error !== null;

	return (
		<div data-state="server-people" className="flex flex-col gap-2">
			<SettingsCard
				title={`Everyone on ${serverName()}`}
				flush={!list.data}
				desc="Only an owner of this server sees this."
				aside={list.data && !list.error && count(list.data.people.length, 'person', 'people')}
			>
				{!may ? (
					<p className={HINT}>
						To see them or end somebody’s access, sign in with your password, or use a device with
						full control.
					</p>
				) : (
					!list.data &&
					(list.error ? (
						<LoadFailed what="who is on this server" list={list} />
					) : (
						<ListLoading what="who is on this server" slow={list.slow} />
					))
				)}
				{list.data?.people.map((p) => (
					<PersonRow
						key={p.principalId}
						data-server-person={p.state}
						mark={<Initial name={p.username} />}
						title={p.username}
						action={
							p.isYou ? undefined : p.state === 'on' ? (
								<PanelButton
									kind="outline"
									disabled={off}
									aria-label={`End ${p.username}’s access`}
									onClick={() => {
										setError(null);
										setEnding(p);
									}}
								>
									End access
								</PanelButton>
							) : p.state === 'ended' ? (
								<PanelButton
									kind="outline"
									disabled={off}
									aria-label={`Bring ${p.username} back`}
									onClick={() => {
										setError(null);
										setRestoring(p);
									}}
								>
									Bring back
								</PanelButton>
							) : undefined
						}
					>
						{stateLine(p, now)}
						{p.state === 'ended' && whatEnded(p) && <span className="block">{whatEnded(p)}</span>}
						{notFinished(p).length > 0 && (
							<div className="pt-2">
								<Note
									tone="warn"
									title={`Ending ${p.username}’s access isn’t finished`}
									action={
										<PanelButton
											{...personOnly}
											kind="outline"
											disabled={off}
											onClick={() => void end(p)}
										>
											{busy === p.principalId ? 'Trying…' : 'Try again'}
										</PanelButton>
									}
								>
									They’re signed out and can’t come back in, but:
									<ul className="m-0 list-disc pl-4">
										{notFinished(p).map((part) => (
											<li key={part}>{part}</li>
										))}
									</ul>
								</Note>
							</div>
						)}
					</PersonRow>
				))}
			</SettingsCard>
			{list.data && <LoadFailed what="who is on this server" list={list} />}
			<p role="status" className={said ? HINT : 'sr-only'}>
				{said}
			</p>
			{error && !ending && !restoring && (
				<p role="alert" className="m-0 text-xs leading-relaxed text-[var(--danger-text)]">
					{error}
				</p>
			)}
			<ConfirmDialog
				open={ending !== null}
				state="people-end"
				title={`End ${ending?.username ?? ''}’s access to ${serverName()}?`}
				keep="Cancel"
				act="End access now"
				acting="Ending…"
				byPerson
				busy={busy !== null}
				error={error}
				onClose={() => setEnding(null)}
				onConfirm={() => ending && void end(ending)}
			>
				{ending && (
					<>
						<ul className="m-0 flex list-none flex-col gap-2.5 p-0">
							{whatEnds(ending).map((l) => (
								<li key={l.what}>
									<span className="block font-medium">{l.what}</span>
									<span className="block text-muted-foreground">{l.more}</span>
								</li>
							))}
						</ul>
						<p className="m-0 border-t border-border-soft pt-3">
							<b className="font-medium">Their projects, conversations and files stay.</b> You can
							bring them back here, with a new password that you set.
						</p>
						<p className="m-0 text-muted-foreground">
							Ikenga can’t reach copies of files on {ending.username}’s own computer, or find keys
							written inside their files.
						</p>
					</>
				)}
			</ConfirmDialog>
			{restoring && (
				<BringBack
					person={restoring}
					busy={busy !== null}
					error={error}
					onClose={() => setRestoring(null)}
					onConfirm={(password) => void restore(restoring, password)}
				/>
			)}
		</div>
	);
}

/** The old password is gone, so whoever brings them back sets the next one. */
function BringBack({
	person: p,
	busy,
	error,
	onClose,
	onConfirm,
}: {
	person: ServerPerson;
	busy: boolean;
	error: string | null;
	onClose: () => void;
	onConfirm: (password: string) => void;
}) {
	const [password, setPassword] = useState('');
	const [again, setAgain] = useState('');
	const [problem, setProblem] = useState<{ at: 'password' | 'again'; text: string } | null>(null);
	const at = (where: 'password' | 'again') => (problem?.at === where ? problem.text : undefined);
	const go = () => {
		if (password.length < MIN_PASSWORD)
			return setProblem({ at: 'password', text: `Use ${MIN_PASSWORD} characters or more.` });
		if (password !== again)
			return setProblem({ at: 'again', text: 'These don’t match. Type the same password twice.' });
		setProblem(null);
		onConfirm(password);
	};
	return (
		<ConfirmDialog
			open
			state="people-restore"
			title={`Bring ${p.username} back?`}
			keep="Cancel"
			act="Bring back"
			acting="Bringing back…"
			kind="primary"
			byPerson
			busy={busy}
			error={error}
			onClose={onClose}
			onConfirm={go}
			fields={
				<>
					<Field
						label={`New password for ${p.username}`}
						type="password"
						autoComplete="new-password"
						value={password}
						disabled={busy}
						onChange={(e) => setPassword(e.target.value)}
						hint={`${MIN_PASSWORD} characters or more. Give it to them yourself. They can change it in Settings.`}
						problem={at('password')}
					/>
					<Field
						label="New password again"
						type="password"
						autoComplete="new-password"
						value={again}
						disabled={busy}
						onChange={(e) => setAgain(e.target.value)}
						problem={at('again')}
					/>
				</>
			}
		>
			<p className="m-0">
				{p.username} signs in with a new password and pairs their devices again. Their projects,
				conversations and files are where they were, and the people they share projects with can
				work there again.
			</p>
			<p className="m-0 text-muted-foreground">
				The rest doesn’t come back by itself: they add their own keys and AI sign-ins again, turn
				their scheduled agents on again, and need new invites to what others shared with them.
				{p.pausedLinks > 0 && ' Their outside links stay paused: they share those files again.'}
			</p>
		</ConfirmDialog>
	);
}

function stateLine(p: ServerPerson, now: number): string {
	switch (p.state) {
		case 'ended': {
			const by = p.endedBy ? ` by ${p.endedBy}` : '';
			const when = p.endedAt === null ? 'Access ended' : `Access ended ${ago(p.endedAt, now)}`;
			const readers = readersLine(p, 'can');
			return `${when}${by}.${readers ? ` ${readers}.` : ''}`;
		}
		case 'off':
			return 'Turned off on the server itself, and only turned on again there.';
		default: {
			const role = p.isAdmin ? 'Owner of this server' : 'Has access';
			return p.isYou
				? `You. ${role}. Only another owner can end your access.`
				: `${role}. ${count(p.devices, 'paired device')}.`;
		}
	}
}
