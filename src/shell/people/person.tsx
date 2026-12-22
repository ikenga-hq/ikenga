// One person on the open project: their role, when their access ends, their
// links to files and, for a server admin, the folders they may open.
//
// Sending mailboxes stay in Services: the server files them under a name of
// their own and doesn't say whose account that is.

import { Link } from '@tanstack/react-router';
import { ChevronLeft } from 'lucide-react';

import { type AccessStatus, accessFileLinksAdminList } from '@/lib/access/client';
import { useNow } from '@/lib/use-now';
import { RootsEditor } from '@/routes/settings/-components/fs-allowlist';
import { PanelButton } from '@/components/ui/panel-button';
import { SettingsBody, SettingsCard, SettingsRow } from '@/shell/settings/section';

import { isLinksAdmin, linksOffered } from './file-link-model';
import { D05_FOCUS } from './focus';
import { ends, LINK_BUTTON, RoleMenu, seen, usePersonChanges } from './members';
import {
	type MembersList,
	type MemberView,
	personName,
	reach,
	roleSentence,
	useMembersList,
	useRoleCaps,
	useTabProject,
} from './members-model';
import { EmptyCard, ListLoading, LoadFailed, serverName, whyFailed } from './parts';
import { type Loaded, useLoaded } from './use-loaded';
import { day } from './when';

export function PersonPage({
	principalId,
	status,
}: {
	principalId: string;
	status: Loaded<AccessStatus>;
}) {
	const { projectId, projectName } = useTabProject();
	const list = useMembersList(projectId, true);
	const name = list.data?.projectName ?? projectName;
	const person = list.data?.members.find((m) => m.principalId === principalId);
	return (
		<div data-state="person" className={D05_FOCUS}>
			<SettingsBody className="pt-6">
				<Link
					to="/settings/members"
					className="inline-flex items-center gap-1.5 self-start text-[13px] text-muted-foreground hover:text-foreground"
				>
					<ChevronLeft aria-hidden className="h-4 w-4" />
					People
				</Link>
				<LoadFailed what={`who has access to ${name}`} list={list} />
				<LoadFailed what="what you may change" list={status} />
				{!list.data && !list.error && <ListLoading what="this person" slow={list.slow} />}
				{person && list.data && (
					<Person
						key={principalId}
						person={person}
						list={list}
						projectId={projectId}
						projectName={name}
						status={status.data}
					/>
				)}
				{list.data && !person && (
					<EmptyCard title={`This person has no access to ${name}`}>
						They were removed, their access ended, or you’re in another project now.
					</EmptyCard>
				)}
			</SettingsBody>
		</div>
	);
}

function Person({
	person,
	list,
	projectId,
	projectName,
	status,
}: {
	person: MemberView;
	list: Loaded<MembersList>;
	projectId: string;
	projectName: string;
	status: AccessStatus | null;
}) {
	const now = useNow(30_000);
	const caps = useRoleCaps(projectId);
	const changes = usePersonChanges(projectId, projectName, list);
	const who = personName(person);
	const canEdit = status?.adminStrength === true && !list.error;
	const admin = isLinksAdmin(status);
	return (
		<>
			<div className="flex flex-wrap items-start gap-4">
				<div className="min-w-0 flex-1 basis-72">
					<h1
						className="m-0 text-2xl font-semibold tracking-tight text-foreground [overflow-wrap:anywhere]"
						style={{ fontFamily: 'var(--font-display)' }}
					>
						{who}
					</h1>
					<p className="m-0 pt-1 text-[13px] text-muted-foreground">
						{seen(person, now)}.{person.lastActiveAt && ` Added ${day(person.addedAt, now)}.`}
					</p>
				</div>
				<PanelButton
					kind="outline"
					disabled={!canEdit || changes.busy}
					onClick={() => changes.askRemove(person)}
				>
					Remove from {projectName}
				</PanelButton>
			</div>
			<SettingsCard title={`In ${projectName}`}>
				<SettingsRow
					label="Role"
					desc={
						person.scope === 'artifact' || caps
							? roleSentence('They', person, caps?.(person.role) ?? [])
							: 'What this role allows is on Roles.'
					}
				>
					<RoleMenu member={person} disabled={!canEdit || changes.busy} onPick={changes.pickRole} />
				</SettingsRow>
				<SettingsRow label="Can reach">
					<span className="text-[13px] [overflow-wrap:anywhere]">{reach(person, projectName)}</span>
				</SettingsRow>
				<SettingsRow label="Access ends" desc="Chosen when they were invited or made a Guest.">
					<span className="text-[13px]">{ends(person.expiresAt, now)}</span>
				</SettingsRow>
				{admin && linksOffered(status) && <TheirLinks person={person} />}
			</SettingsCard>
			{changes.dialogs}
			{admin && person.username && (
				<SettingsCard
					title={`Folders on ${serverName()}`}
					aside="Only server admins see this"
					desc="They can open these in Files and as projects, but see only what their own system user may read."
					flush
				>
					<RootsEditor
						key={person.username}
						principal={person.username}
						askCopy="Only a server admin can change this."
						resetHint="Back to their home folder only"
					/>
				</SettingsCard>
			)}
		</>
	);
}

function TheirLinks({ person }: { person: MemberView }) {
	const links = useLoaded(person.principalId, () =>
		accessFileLinksAdminList({ ownerPrincipalId: person.principalId })
	);
	const n = links.data?.links.length;
	return (
		<SettingsRow
			label="Links to files"
			desc={
				links.error
					? `Couldn’t read their links. ${whyFailed(links.error)}`
					: n === undefined
						? 'Reading…'
						: n === 0
							? 'None of their links are on.'
							: `${n} ${n === 1 ? 'link is' : 'links are'} on. Removing this person doesn’t turn them off.`
			}
		>
			<Link to="/settings/links" search={{ owner: person.principalId }} className={LINK_BUTTON}>
				See their links
			</Link>
		</SettingsRow>
	);
}
