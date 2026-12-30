// What somebody who left still has on the server, besides what a new owner
// got: how much of it, never what it is. It is kept for 30 days; then Ikenga
// asks the owner to delete it or to keep it longer. Nothing goes by itself.
//
// Every button here is a person's to press: an agent can't delete anything of
// theirs, or choose how long it is kept.

import { useState } from 'react';

import { Dialog, DialogContent, DialogDescription } from '@/components/ui/dialog';
import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import {
	type Amount,
	accessPeopleFilesDelete,
	accessPeopleFilesKeep,
	type Handover,
	type KeptFiles,
	parseAccessError,
} from '@/lib/access/client';
import { personOnly } from '@/lib/person-only';
import { useNow } from '@/lib/use-now';
import { formatBytes } from '@/shell/backup/words';
import { SettingsCard } from '@/shell/settings/section';

import { isSettled } from './leaving-projects';
import {
	ConfirmDialog,
	DIALOG,
	DIALOG_BODY,
	DialogFoot,
	DialogHead,
	FIELD_ERROR,
	ListLoading,
	LoadFailed,
	Note,
	notDone,
	PersonRow,
	RadioCards,
	sentence,
} from './parts';
import { count } from './server-people-words';
import type { Loaded } from './use-loaded';
import { ago, day } from './when';

const DAY = 86_400_000;
const FIRST = 30;

/** Something about them waits for the owner now. */
export const filesLeft = (f: KeptFiles) => f.due || (f.deletingAt !== null && f.deletedAt === null);

const much = (a: Amount) => `${count(a.files, 'file')}, ${formatBytes(a.bytes)}`;

type Keep = '30' | '90' | 'open';
const DAYS: Readonly<Record<Keep, 30 | 90 | null>> = { '30': 30, '90': 90, open: null };

/** The three ways to keep them. In the first 30 days they count from the day
 *  the access ended, and after that from now. */
export function keepOptions(f: KeptFiles, now: number) {
	const first = now < f.deleteFrom;
	const from = first ? f.endedAt : now;
	const at = (days: number) => day(from + days * DAY, now);
	return [
		{
			id: '30' as const,
			label: `Until ${at(FIRST)}`,
			sub: first ? '30 days after their access ended.' : '30 more days.',
		},
		{
			id: '90' as const,
			label: `Until ${at(90)}`,
			sub: first ? '90 days after their access ended.' : '90 more days.',
		},
		{ id: 'open' as const, label: 'Until you decide', sub: 'Ikenga doesn’t ask again.' },
	];
}

export function LeavingFiles({
	who,
	principalId,
	files,
	projects,
	onChanged,
}: {
	who: string;
	principalId: string;
	files: Loaded<KeptFiles>;
	projects: Loaded<Handover>;
	/** Something else on the page may read differently now. */
	onChanged: () => void;
}) {
	const now = useNow(30_000);
	const [open, setOpen] = useState<'keep' | 'delete' | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const f = files.data;
	const off = busy || files.error !== null;

	const change = async (act: () => Promise<KeptFiles>, still: string) => {
		setBusy(true);
		setError(null);
		try {
			const next = await act();
			files.patch(() => next);
			setOpen(null);
			onChanged();
		} catch (e) {
			setError(notDone(still, parseAccessError(e)));
			void files.reload();
		} finally {
			setBusy(false);
		}
	};
	const show = (what: 'keep' | 'delete' | null) => {
		setError(null);
		setOpen(what);
	};
	const remove = () =>
		void change(() => accessPeopleFilesDelete(principalId), 'It isn’t known that they’re gone.');

	const undecided = projects.data?.projects.filter((p) => !isSettled(p)).length ?? 0;
	return (
		<>
			<SettingsCard
				title="Their other files"
				aside={f && (f.deletedAt !== null ? 'Deleted' : filesLeft(f) ? '1 left' : 'Kept')}
				desc={
					f?.deletedAt != null
						? `What ${who} had on this server is gone.`
						: `Everything of ${who}’s that is still on this server. You see how much there is, not what it is.`
				}
				flush={!f}
			>
				<LoadFailed what={`how much ${who} has here`} list={files} />
				{!f && !files.error && <ListLoading what={`how much ${who} has here`} slow={files.slow} />}
				{f && f.deletingAt === null && (
					<>
						<Amounts files={f} />
						<PersonRow
							data-leaving-files={f.due ? 'due' : 'kept'}
							mark={null}
							title={
								f.due
									? 'Delete them, or keep them longer?'
									: f.askAt === null
										? 'Kept until you decide'
										: `Kept until ${day(f.askAt, now)}`
							}
							action={
								<>
									<PanelButton
										{...personOnly}
										kind={f.due ? 'outline' : 'quiet'}
										disabled={off}
										onClick={() => show('keep')}
									>
										{f.due ? 'Keep them longer…' : 'Change…'}
									</PanelButton>
									{now >= f.deleteFrom && f.there && !f.trouble && (
										<PanelButton
											{...personOnly}
											kind="outline"
											disabled={off || undecided > 0 || !projects.data?.known}
											onClick={() => show('delete')}
										>
											Delete them…
										</PanelButton>
									)}
								</>
							}
						>
							{keptWords(f, now)}
							{now >= f.deleteFrom && !f.trouble && undecided > 0 && (
								<span className="block text-foreground">
									Before you can delete them, decide on each project above:{' '}
									{count(undecided, 'is', 'are')} left.
								</span>
							)}
							{f.trouble && (
								<span className="block text-foreground">
									They can’t be deleted from here: {f.trouble}. Whoever runs the server can do it.
								</span>
							)}
						</PersonRow>
					</>
				)}
				{f && f.deletingAt !== null && f.deletedAt === null && (
					<PersonRow
						data-leaving-files={f.problem ? 'stuck' : 'deleting'}
						mark={null}
						title={f.problem ? 'Not all of it is deleted' : 'Being deleted'}
						action={
							f.problem && (
								<PanelButton {...personOnly} kind="outline" disabled={off} onClick={remove}>
									{busy ? 'Trying…' : 'Try again'}
								</PanelButton>
							)
						}
					>
						{f.problem
							? `${sentence(f.problem)} Nobody can open what is left.`
							: `${f.gone ? `${much(f.gone)}. ` : ''}You can leave this page.`}
						{error && open === null && (
							<p role="alert" className={FIELD_ERROR}>
								{error}
							</p>
						)}
					</PersonRow>
				)}
				{f && f.deletedAt !== null && (
					<PersonRow data-leaving-files="deleted" mark={null} title="Deleted for good">
						{[
							...(f.gone ? [`${much(f.gone)}.`] : []),
							`${f.deletedBy ?? 'Somebody'} chose this, and it was done ${ago(f.deletedAt, now)}.`,
							'Backups from before that can still hold copies.',
						].join(' ')}
					</PersonRow>
				)}
			</SettingsCard>
			{f && open === 'keep' && (
				<KeepDialog
					files={f}
					now={now}
					busy={busy}
					error={error}
					onClose={() => show(null)}
					onKeep={(keep) =>
						void change(
							() => accessPeopleFilesKeep(principalId, DAYS[keep]),
							'Nothing was changed.'
						)
					}
				/>
			)}
			{f?.there && (
				<ConfirmDialog
					open={open === 'delete'}
					state="delete-files"
					title={`Delete everything of ${who}’s here?`}
					keep="Keep them"
					act="Delete for good"
					acting="Deleting…"
					byPerson
					busy={busy}
					error={error}
					onClose={() => show(null)}
					onConfirm={remove}
				>
					<p className="m-0">
						This can’t be undone, by you or by {who}. It deletes{' '}
						{much({
							files: f.there.projects.files + f.there.outside.files + f.there.records.files,
							bytes: f.there.projects.bytes + f.there.outside.bytes + f.there.records.bytes,
						})}
						:
					</p>
					<ul className="m-0 flex list-disc flex-col gap-1.5 pl-4">
						{f.there.projects.files > 0 && (
							<>
								<li>The projects you kept closed. Whoever could still read one no longer can.</li>
								<li>
									The originals of projects that have a new owner. The new owner’s copy isn’t
									touched.
								</li>
							</>
						)}
						<li>Their files outside any project, their conversations and their settings.</li>
					</ul>
					<p className="m-0 text-muted-foreground">
						Backups made before today still hold copies, and so may {who}’s own computer.
						{f.there.elsewhere > 0 &&
							` ${count(f.there.elsewhere, 'project is', 'projects are')} in a folder somewhere else on this server. Those files stay.`}
					</p>
				</ConfirmDialog>
			)}
		</>
	);
}

function keptWords(f: KeptFiles, now: number): string {
	const chosen = f.keptBy ? `${f.keptBy} chose this. ` : '';
	if (f.due)
		return `They’ve been closed since ${day(f.endedAt, now)}. Until you choose, they stay as they are.`;
	if (f.askAt === null) return `${chosen}Ikenga doesn’t ask, and deletes nothing by itself.`;
	return `${chosen}Ikenga asks you on that day what to do. It deletes nothing by itself.`;
}

function Amounts({ files: { there } }: { files: KeptFiles }) {
	if (!there)
		return (
			<div className="px-4 py-3">
				<Note tone="warn" title="How much there is couldn’t be read">
					Nothing was changed. Whoever runs the server can look.
				</Note>
			</div>
		);
	const rows = [
		{
			name: 'In projects',
			amount: there.projects,
			what: 'With the originals of projects that have a new owner.',
		},
		{ name: 'Outside any project', amount: there.outside, what: 'Closed. Nobody can open them.' },
		{
			name: 'Conversations and settings',
			amount: there.records,
			what: 'What Ikenga keeps for them.',
		},
	];
	return (
		<>
			{rows.map(({ name, amount, what }) => (
				<PersonRow
					key={name}
					data-leaving-amount=""
					mark={null}
					title={name}
					action={
						<span className="text-[13px] text-muted-foreground tabular-nums">
							{amount.files === 0 ? 'Nothing' : much(amount)}
						</span>
					}
				>
					{what}
				</PersonRow>
			))}
			{there.elsewhere > 0 && (
				<p className="m-0 px-4 py-3 text-xs leading-relaxed text-muted-foreground">
					{count(there.elsewhere, 'project is', 'projects are')} in a folder somewhere else on this
					server. That isn’t counted here, and Ikenga never deletes it.
				</p>
			)}
		</>
	);
}

function KeepDialog({
	files,
	now,
	busy,
	error,
	onClose,
	onKeep,
}: {
	files: KeptFiles;
	now: number;
	busy: boolean;
	error: string | null;
	onClose: () => void;
	onKeep: (keep: Keep) => void;
}) {
	const [keep, setKeep] = useState<Keep>(files.askAt === null ? 'open' : '30');
	return (
		<Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
			<DialogContent data-state="keep-files" showCloseButton={false} className={DIALOG}>
				<DialogHead title="How long are they kept?" />
				<DialogDescription asChild>
					<div className={cn(DIALOG_BODY, 'pt-2 text-foreground')}>
						<p className="m-0">
							On that day Ikenga asks what to do with them. It deletes nothing by itself.
						</p>
						<RadioCards
							legend="Keep them"
							value={keep}
							options={keepOptions(files, now)}
							disabled={busy}
							onChange={setKeep}
						/>
					</div>
				</DialogDescription>
				{error && (
					<p role="alert" className={cn(FIELD_ERROR, 'px-5 pb-4')}>
						{error}
					</p>
				)}
				<DialogFoot>
					<PanelButton kind="outline" disabled={busy} onClick={onClose}>
						Cancel
					</PanelButton>
					<PanelButton {...personOnly} kind="primary" disabled={busy} onClick={() => onKeep(keep)}>
						{busy ? 'One moment…' : 'Save'}
					</PanelButton>
				</DialogFoot>
			</DialogContent>
		</Dialog>
	);
}
