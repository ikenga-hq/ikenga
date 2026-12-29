// Everyone with an account on this server, for its owner: end somebody's
// access, and turn it back on. Not on one computer, and not in a shared
// project. The server checks all of it again.

import { useState } from 'react';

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
			more:
				p.devices > 0
					? `In every browser, and on ${count(p.devices, 'paired device')}. They can’t sign in again.`
					: 'In every browser. They can’t sign in again.',
		},
		{
			what: `Everything running for ${name} stops`,
			more: 'Terminals, conversations, agents and scheduled jobs. Unsaved work in them can be lost.',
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
			more: 'Nobody can open a file with one while their access is off.',
		});
	const readers = readersLine(p, 'keep');
	if (readers)
		lines.push({
			what: readers,
			more: 'Nobody can change anything or run agents there while their access is off.',
		});
	return lines;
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
			setError(notDone(still, parseAccessError(e)));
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
				a.workStopped
					? `${a.username} no longer has access. Everything of theirs has stopped.`
					: `${a.username} no longer has access, but some of their work may still be running.`,
			p.state === 'ended'
				? `Some of ${p.username}’s work may still be running.`
				: `${p.username} still has access.`
		);
	const restore = (p: ServerPerson) =>
		run(
			p,
			accessPeopleRestore,
			(a) => `${a.username} has access again.`,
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
									aria-label={`Turn ${p.username}’s access back on`}
									onClick={() => {
										setError(null);
										setRestoring(p);
									}}
								>
									Turn access back on
								</PanelButton>
							) : undefined
						}
					>
						{stateLine(p, now)}
						{p.state === 'ended' && !p.workStopped && (
							<div className="pt-2">
								<Note
									tone="warn"
									title={`Some of ${p.username}’s work may still be running`}
									action={
										<PanelButton
											{...personOnly}
											kind="outline"
											disabled={off}
											onClick={() => void end(p)}
										>
											{busy === p.principalId ? 'Stopping…' : 'Try again'}
										</PanelButton>
									}
								>
									They’re signed out and can’t come back in, but Ikenga couldn’t see everything of
									theirs stop.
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
							<b className="font-medium">Nothing is deleted.</b> You can turn their access back on
							here. They then pair their devices again, and need new invites.
						</p>
						<p className="m-0 text-muted-foreground">
							Ikenga can’t reach copies of files on {ending.username}’s own computer.
						</p>
					</>
				)}
			</ConfirmDialog>
			<ConfirmDialog
				open={restoring !== null}
				state="people-restore"
				title={`Turn ${restoring?.username ?? ''}’s access back on?`}
				keep="Cancel"
				act="Turn back on"
				acting="Turning on…"
				kind="primary"
				byPerson
				busy={busy !== null}
				error={error}
				onClose={() => setRestoring(null)}
				onConfirm={() => restoring && void restore(restoring)}
			>
				{restoring && (
					<>
						<p className="m-0">
							{restoring.username} can sign in again with the password they had, and finds
							everything where it was. The people they share projects with can work there again.
						</p>
						<p className="m-0 text-muted-foreground">
							Their devices have to be paired again, and cancelled invites stay cancelled.{' '}
							{restoring.outsideLinks > 0 && 'Their outside links work again at once.'}
						</p>
					</>
				)}
			</ConfirmDialog>
		</div>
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
