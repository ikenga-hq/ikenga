// Settings › People: who can work in the open project, who was invited, and
// what others shared with you. On one computer there is nobody to invite, so
// it shows you and your devices, and what a server would add.
//
// The access commands decide everything here. A list that couldn't be read is
// never shown as "nobody", and an old one can't be changed.

import { Link, useSearch } from '@tanstack/react-router';
import { ChevronDown, Laptop, Plus, Smartphone } from 'lucide-react';
import { useId, useRef, useState } from 'react';

import { Dialog, DialogContent } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { FloatingToastChip } from '@/components/ui/floating-toast-chip';
import { cn } from '@/components/ui/utils';
import {
	type AccessStatus,
	accessFileLinkAdminRevoke,
	accessFileLinksAdminList,
	accessInviteRevoke,
	accessMemberRemove,
	accessMemberRestore,
	accessMemberSetRole,
	accessSharesList,
	parseAccessError,
} from '@/lib/access/client';
import { ROLE_NAMES, TIER_WORDS } from '@/lib/access/words';
import { useShellStore } from '@/lib/shell/shell-store';
import { currentShare, openExternalUrl } from '@/lib/transport';
import { useNow } from '@/lib/use-now';
import { PanelButton } from '@/components/ui/panel-button';
import { PageAction } from '@/shell/settings/header';
import { SELECT, SettingsBody, SettingsCard } from '@/shell/settings/section';

import { isPhone } from './devices-model';
import { PairSheet } from './devices-pair-sheet';
import { isLinksAdmin } from './file-link-model';
import { D05_FOCUS } from './focus';
import { PeopleTabs } from './frame';
import { InviteDialog } from './invite-dialog';
import {
	DAY_MS,
	ENDS_CHOICES,
	filePathProblem,
	type InviteView,
	type MemberRole,
	type MembersList,
	type MemberView,
	oneFileAnswers,
	personName,
	reach,
	ROLE_CHOICES,
	type Roles,
	roleSentence,
	shareDisabledReason,
	useAccessStatus,
	useMembersList,
	useRoles,
	useTabProject,
} from './members-model';
import {
	CELL,
	CELL_ACT,
	CELL_MENU,
	CELL_QUIET,
	ChoiceMenu,
	ConfirmDialog,
	DIALOG,
	DIALOG_BODY,
	DialogFoot,
	DialogHead,
	EmptyCard,
	FIELD,
	FIELD_ERROR,
	HINT,
	Initial,
	LABEL,
	ListLoading,
	LoadFailed,
	Note,
	notDone,
	PersonRow,
	ROW,
	serverName,
	Table,
	whyFailed,
} from './parts';
import { PersonPage } from './person';
import { SharedWithYou, type ShareView } from './shared-with-you';
import { useDevices, useDevicesView } from './use-devices';
import { type Loaded, useLoaded } from './use-loaded';
import { ago, capital, day, until } from './when';

export const SERVER_GUIDE =
	'https://github.com/ikenga-hq/ikenga/blob/main/scripts/server/README.md';

export function MembersTab() {
	const { status, tier, loaded, read } = useAccessStatus();
	const person = useSearch({ strict: false, select: (s) => (s as { person?: string }).person });
	if (!loaded) {
		return (
			<SettingsBody>
				<ListLoading what="who has access" slow={read.slow} />
			</SettingsBody>
		);
	}
	if (tier === 't0') return <JustYou />;
	return person && !currentShare() ? (
		<PersonPage principalId={person} status={read} />
	) : (
		<ProjectPeople status={status} read={read} />
	);
}

// ── one computer ─────────────────────────────────────────────────────────────

function JustYou() {
	const name = useShellStore((s) => s.userName).trim();
	const now = useNow(30_000);
	const { view } = useDevicesView();
	const list = useDevices();
	const [pairing, setPairing] = useState(false);
	const status = list.data?.status ?? null;
	const paired = (list.data?.devices ?? []).filter((d) => d.kind === 'paired');
	const mayPair = list.data !== null && !list.error && status?.adminStrength !== false;
	return (
		<div data-setting="members" data-state="members" className={D05_FOCUS}>
			<SettingsBody>
				<SettingsCard title="You">
					<PersonRow
						mark={<Initial name={name || 'You'} />}
						title={name || 'You'}
						action={
							<Link to="/settings/profile" search={{ show: 'profile' }} className={LINK_BUTTON}>
								{name ? 'Edit name' : 'Add your name'}
							</Link>
						}
					>
						Owner.{' '}
						{status?.credential.via === 'device'
							? `From this device you can ${TIER_WORDS[status.credential.tier].may}.`
							: 'You can do everything here.'}
					</PersonRow>
				</SettingsCard>
				<SettingsCard title="Use it from somewhere else">
					<PersonRow
						mark={<Smartphone aria-hidden className="h-4 w-4 text-muted-foreground" />}
						title="Pair your phone or another computer"
						action={
							<PanelButton kind="primary" disabled={!mayPair} onClick={() => setPairing(true)}>
								Pair a device
							</PanelButton>
						}
					>
						Watch your agents and answer them when you’re away from this desk.
					</PersonRow>
					{paired.map((d) => {
						const Icon = isPhone(d) ? Smartphone : Laptop;
						return (
							<PersonRow
								key={d.deviceId}
								data-paired-device=""
								mark={<Icon aria-hidden className="h-4 w-4 text-muted-foreground" />}
								title={d.name}
								action={
									<>
										<span className="text-[13px] text-muted-foreground">
											{d.thisDevice
												? 'This device'
												: d.lastSeenAt
													? `Last seen ${ago(d.lastSeenAt, now)}`
													: 'Not seen since pairing'}
										</span>
										<Link
											to="/settings/devices"
											search={{ show: 'devices' }}
											aria-label={`Manage ${d.name}`}
											className={LINK_BUTTON}
										>
											Manage
										</Link>
									</>
								}
							>
								May {TIER_WORDS[d.tier].may}
							</PersonRow>
						);
					})}
					{list.error && (
						<div role="alert" className="flex flex-wrap items-center gap-3 px-4 py-3 text-[13px]">
							<span className="flex-1 basis-56">
								Couldn’t read your paired devices. {whyFailed(list.error)}
							</span>
							<PanelButton kind="outline" onClick={() => void list.reload()}>
								Try again
							</PanelButton>
						</div>
					)}
				</SettingsCard>
				<SettingsCard title="Work with someone else" flush>
					<EmptyCard
						title="Inviting people needs an Ikenga server"
						action={
							<PanelButton
								kind="outline"
								onClick={() => void openExternalUrl(SERVER_GUIDE).catch(() => {})}
							>
								How to set up a server
							</PanelButton>
						}
					>
						This copy is for one person, so nobody else can sign in to it. On a server with accounts
						you can invite people to a project, choose what they may do, and share single files by
						link.
					</EmptyCard>
				</SettingsCard>
			</SettingsBody>
			{view && <PairSheet open={pairing} onOpenChange={setPairing} view={view} />}
		</div>
	);
}

export const LINK_BUTTON =
	'inline-flex h-8 items-center rounded-[var(--radius-sm)] border border-[var(--edge)] bg-[var(--bg-raised)] px-3 text-[13px] font-medium text-foreground hover:bg-[var(--bg-sunken)]';

// ── a server with accounts ───────────────────────────────────────────────────

function ProjectPeople({
	status,
	read,
}: {
	status: AccessStatus | null;
	read: Loaded<AccessStatus>;
}) {
	const root = useRef<HTMLDivElement>(null);
	const { projectId, projectName, hasFolder } = useTabProject();
	const share = currentShare();
	const canList = !share || share.role === 'operator';
	const list = useMembersList(projectId, canList);
	const [inviting, setInviting] = useState<'new' | InviteView | null>(null);
	const name = list.data?.projectName ?? projectName;
	const whyNot = shareDisabledReason({
		tier: 't1',
		adminStrength: status?.adminStrength ?? null,
		shareRole: share?.role ?? null,
		inShare: share != null,
		hasFolder,
	});
	const nobody =
		list.data !== null && list.data.members.length === 0 && list.data.invites.length === 0;
	const whyId = useId();
	const invite = (kind: 'primary' | 'outline') => (
		<PanelButton
			kind={kind}
			disabled={whyNot !== null}
			aria-describedby={whyNot ? whyId : undefined}
			onClick={() => setInviting('new')}
		>
			{kind === 'primary' && <Plus aria-hidden className="mr-1.5 h-4 w-4" />}
			Invite someone
		</PanelButton>
	);

	return (
		<div
			ref={root}
			data-setting="members"
			data-state={nobody || !list.data ? 'members' : 'members-shared'}
			className={D05_FOCUS}
		>
			<SettingsBody>
				{canList && <PageAction near={root}>{invite('primary')}</PageAction>}
				<PeopleTabs />
				<LoadFailed what="what you may change" list={read} />
				{share && !canList ? (
					<YourAccess me={status?.principal.username ?? null} />
				) : (
					<>
						{whyNot && (
							<p id={whyId} className={HINT} data-why-no-invite="">
								You can’t invite anyone from here. {whyNot}
							</p>
						)}
						<SettingsCard
							title={`With access to ${name}`}
							flush
							aside={
								list.data && !list.error && <span>{people(list.data.members.length + 1)}</span>
							}
						>
							<div className="flex flex-col gap-2">
								<LoadFailed what="who has access" list={list} />
								{!list.data ? (
									!list.error && <ListLoading what="who has access" slow={list.slow} />
								) : (
									<PeopleTable
										list={list}
										data={list.data}
										name={name}
										projectId={projectId}
										status={status}
										canEdit={!share && status?.adminStrength === true && !list.error}
									/>
								)}
								{nobody && !list.error && (
									<EmptyCard title="Only you so far" action={invite('outline')}>
										Invite someone to work in {name}, or share a single file. You choose what they
										may do.
									</EmptyCard>
								)}
								{share && list.data && (
									<p className={HINT}>Only the owner can change a role or remove someone.</p>
								)}
							</div>
						</SettingsCard>
						{list.data && list.data.invites.length > 0 && (
							<Invitations
								list={list}
								data={list.data}
								name={name}
								disabled={status?.adminStrength !== true || list.error !== null}
								onInviteAgain={whyNot === null ? setInviting : null}
							/>
						)}
					</>
				)}
				{!share && <SharedWithYou />}
			</SettingsBody>
			{inviting && (
				<InviteDialog
					projectId={projectId}
					projectName={name}
					again={inviting === 'new' ? undefined : inviting}
					onClose={() => setInviting(null)}
					onIssued={() => void list.reload()}
				/>
			)}
		</div>
	);
}

const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;

/** In someone else's project, for a role that can't see the list. */
function YourAccess({ me }: { me: string | null }) {
	const share = currentShare()!;
	const shares = useLoaded('shares', () => accessSharesList() as Promise<ShareView[]>);
	const now = useNow(60_000);
	const mine = shares.data?.find((s) => s.projectKey === share.projectKey);
	return (
		<SettingsCard title="Your access" flush>
			<div className="flex flex-col gap-2">
				<div className="rounded-[var(--radius-lg)] border border-border bg-[var(--bg-surface)]">
					<PersonRow mark={<Initial name={me ?? 'You'} />} title={me ?? 'You'}>
						You. {ROLE_NAMES[share.role]},{' '}
						{lower(
							reach({ ...share, artifactPath: share.artifactPath ?? null }, share.projectName)
						)}
						{mine?.expiresAt ? `, until ${day(mine.expiresAt, now)}` : ''}.
					</PersonRow>
				</div>
				<Note tone="info" title="You can’t see who else has access">
					Only the owner and operators can.{' '}
					{share.ownerUsername && `Ask ${share.ownerUsername} to change your role.`}
				</Note>
			</div>
		</SettingsCard>
	);
}

const lower = (s: string) => s.replace(/^All of/, 'all of');

/** Changes someone's role or removes them, and what came of it. Used by the
 *  table and by one person's page. */
export function usePersonChanges(
	projectId: string,
	projectName: string,
	list: Loaded<MembersList>,
	status: AccessStatus | null
) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [removing, setRemoving] = useState<MemberView | null>(null);
	const [removed, setRemoved] = useState<{ member: MemberView; links: number } | null>(null);
	const [linksToo, setLinksToo] = useState(false);
	const [toGuest, setToGuest] = useState<MemberView | null>(null);
	const [widening, setWidening] = useState<{ member: MemberView; role: MemberRole } | null>(null);
	const roles = useRoles(projectId);
	const admin = isLinksAdmin(status);
	const theirLinks = useLoaded(removing && admin ? removing.principalId : null, () =>
		accessFileLinksAdminList({ ownerPrincipalId: removing!.principalId })
	);
	const linksOn = theirLinks.data?.links.length ?? 0;

	const setRole = async (
		m: MemberView,
		role: MemberRole,
		extra?: { artifactPath: string; expiresAt: number }
	) => {
		setBusy(true);
		setError(null);
		try {
			await accessMemberSetRole({ projectId, principalId: m.principalId, role, ...extra });
			setToGuest(null);
			setWidening(null);
		} catch (e) {
			setError(notDone(`${personName(m)} still is ${ROLE_NAMES[m.role]}.`, parseAccessError(e)));
		} finally {
			await list.reload();
			setBusy(false);
		}
	};
	const pickRole = (member: MemberView, role: MemberRole) => {
		if (role === member.role) return;
		setError(null);
		if (role === 'guest') setToGuest(member);
		// The server opens the whole project and drops the end date here.
		else if (member.role === 'guest') setWidening({ member, role });
		else void setRole(member, role);
	};
	const remove = async (m: MemberView) => {
		setBusy(true);
		setError(null);
		try {
			await accessMemberRemove(projectId, m.principalId);
			list.patch((l) => ({
				...l,
				members: l.members.filter((x) => x.principalId !== m.principalId),
			}));
		} catch (e) {
			setError(notDone(`${personName(m)} still has access.`, parseAccessError(e)));
			setBusy(false);
			void list.reload();
			return;
		}
		// Their links are a separate change: it can fail after the removal worked.
		let turnedOff = 0;
		try {
			if (linksToo && linksOn > 0) {
				turnedOff = (await accessFileLinkAdminRevoke({ ownerPrincipalId: m.principalId })).revoked;
				const left = await accessFileLinksAdminList({ ownerPrincipalId: m.principalId });
				if (left.links.length > 0) throw new Error(`${left.links.length} are still on`);
			}
		} catch (e) {
			setError(
				`${personName(m)} no longer has access, but links they made may still be on. ${whyFailed(parseAccessError(e))} Check in Links to files.`
			);
		} finally {
			setRemoving(null);
			setRemoved({ member: m, links: turnedOff });
			setBusy(false);
			void list.reload();
		}
	};
	const restore = async (m: MemberView) => {
		setRemoved(null);
		setError(null);
		try {
			await accessMemberRestore(projectId, m.principalId);
		} catch (e) {
			setError(notDone(`${personName(m)} wasn’t put back.`, parseAccessError(e)));
		} finally {
			void list.reload();
		}
	};
	const asking = removing !== null || widening !== null || toGuest !== null;

	return {
		busy,
		roles,
		pickRole,
		askRemove: (m: MemberView) => {
			setError(null);
			setLinksToo(false);
			setRemoving(m);
		},
		dialogs: (
			<>
				{error && !asking && (
					<p role="alert" className={FIELD_ERROR}>
						{error}
					</p>
				)}
				<ConfirmDialog
					open={removing !== null}
					state="members-remove"
					title={`Remove ${removing ? personName(removing) : ''} from ${projectName}?`}
					keep="Keep them"
					act="Remove"
					acting="Removing…"
					busy={busy}
					error={error}
					onClose={() => setRemoving(null)}
					onConfirm={() => removing && void remove(removing)}
				>
					<p className="m-0">
						They lose access to this project at once, and anything they have open from it closes.
					</p>
					<p className="m-0 text-muted-foreground">
						Their account on {serverName()} stays. You can undo this for 10 seconds.
					</p>
					<TheirLinks
						admin={admin}
						list={theirLinks}
						ticked={linksToo}
						disabled={busy}
						onTick={setLinksToo}
					/>
				</ConfirmDialog>
				<ConfirmDialog
					open={widening !== null}
					state="members-widen"
					title={`Open all of ${projectName} to ${widening ? personName(widening.member) : ''}?`}
					keep="Keep as Guest"
					act={`Make ${widening ? ROLE_NAMES[widening.role] : ''}`}
					acting="Changing…"
					busy={busy}
					error={error}
					onClose={() => setWidening(null)}
					onConfirm={() => widening && void setRole(widening.member, widening.role)}
				>
					{widening && (
						<>
							<p className="m-0">
								{roleSentence('They', { role: widening.role, scope: 'project' }, roles)}
							</p>
							<p className="m-0">
								Today the only file they can open is {widening.member.artifactPath ?? 'one file'},
								and their access has an end date. That end date goes away.
							</p>
						</>
					)}
				</ConfirmDialog>
				{toGuest && (
					<GuestDialog
						member={toGuest}
						roles={roles}
						busy={busy}
						error={error}
						onClose={() => setToGuest(null)}
						onPick={(artifactPath, expiresAt) =>
							void setRole(toGuest, 'guest', { artifactPath, expiresAt })
						}
					/>
				)}
				{removed && (
					<div data-member-toast="removed">
						<FloatingToastChip
							anchor="viewport-bottom-right"
							className="text-[13px]"
							label={`${personName(removed.member)} no longer has access.${
								removed.links > 0
									? ` ${removed.links} ${removed.links === 1 ? 'link is' : 'links are'} off, and Undo won’t turn ${removed.links === 1 ? 'it' : 'them'} on again.`
									: ''
							}`}
							action={{ label: 'Undo', onClick: () => void restore(removed.member) }}
							ttlMs={10_000}
							onDismiss={() => setRemoved(null)}
						/>
					</div>
				)}
			</>
		),
	};
}

/** Links someone made are theirs, not the project's, so removing them from it
 *  leaves the links on unless you say otherwise. */
function TheirLinks({
	admin,
	list,
	ticked,
	disabled,
	onTick,
}: {
	admin: boolean;
	list: Pick<Loaded<{ links: unknown[] }>, 'data' | 'error'>;
	ticked: boolean;
	disabled: boolean;
	onTick: (on: boolean) => void;
}) {
	if (!admin) {
		return (
			<p className="m-0">
				Links to files they made keep working. This page can’t tell how many are on: only a server
				admin can see that.
			</p>
		);
	}
	if (list.error) {
		return (
			<p className="m-0">
				Links to files they made keep working. Couldn’t read how many are on.{' '}
				{whyFailed(list.error)}
			</p>
		);
	}
	if (!list.data) return <p className="m-0">Checking for links to files they made…</p>;
	const n = list.data.links.length;
	if (n === 0) return <p className="m-0">None of the links to files they made are on.</p>;
	const links = n === 1 ? '1 link' : `${n} links`;
	return (
		<>
			<p className="m-0">
				{links} to files they made {n === 1 ? 'is' : 'are'} still on, counting every project. Anyone
				with {n === 1 ? 'it' : 'one'} can open the file.
			</p>
			<label className="flex items-center gap-2">
				<input
					type="checkbox"
					checked={ticked}
					disabled={disabled}
					onChange={(e) => onTick(e.target.checked)}
					className="h-4 w-4 accent-[var(--fg)]"
				/>
				Also turn off {n === 1 ? 'that link' : `all ${n} links`}
			</label>
		</>
	);
}

function PeopleTable({
	list,
	data,
	name,
	projectId,
	status,
	canEdit,
}: {
	list: Loaded<MembersList>;
	data: MembersList;
	name: string;
	projectId: string;
	status: AccessStatus | null;
	canEdit: boolean;
}) {
	const now = useNow(30_000);
	const changes = usePersonChanges(projectId, name, list, status);
	const inShare = currentShare() !== null;
	return (
		<>
			<Table
				label={`People with access to ${name}`}
				columns={['Person', 'Role', 'Can reach', 'Access ends', 'Change']}
			>
				<tr className={ROW} data-member="owner">
					<td className={cn(CELL, 'min-w-40')}>
						<span className="flex items-center gap-3">
							<Initial name={data.owner.username ?? 'Owner'} />
							<span>
								<span className="block font-medium">{data.owner.username ?? 'The owner'}</span>
								{!inShare && <span className="block text-xs text-muted-foreground">You</span>}
							</span>
						</span>
					</td>
					<td className={CELL}>Owner</td>
					<td className={CELL}>Everything</td>
					<td className={CELL_QUIET}>Never</td>
					<td className={CELL_ACT}>Fixed</td>
				</tr>
				{data.members.map((m) => (
					<tr key={m.principalId} className={ROW} data-member={m.role}>
						<td className={CELL}>
							<span className="flex items-center gap-3">
								<Initial name={personName(m)} />
								<span className="min-w-0">
									{inShare ? (
										<span className="block font-medium">{personName(m)}</span>
									) : (
										<Link
											to="/settings/members"
											search={{ person: m.principalId }}
											className="font-medium underline underline-offset-2"
										>
											{personName(m)}
										</Link>
									)}
									<span className="block text-xs text-muted-foreground">{seen(m, now)}</span>
								</span>
							</span>
						</td>
						<td className={CELL}>
							{canEdit ? (
								<RoleMenu
									member={m}
									roles={changes.roles}
									disabled={changes.busy}
									onPick={changes.pickRole}
								/>
							) : (
								ROLE_NAMES[m.role]
							)}
						</td>
						<td className={CELL}>{reach(m, name)}</td>
						<td className={m.expiresAt ? CELL : CELL_QUIET}>{ends(m.expiresAt, now)}</td>
						<td className={CELL_ACT}>
							{!inShare && (
								<PanelButton
									kind="quiet"
									disabled={!canEdit || changes.busy}
									aria-label={`Remove ${personName(m)}`}
									onClick={() => changes.askRemove(m)}
								>
									Remove
								</PanelButton>
							)}
						</td>
					</tr>
				))}
			</Table>
			{changes.dialogs}
		</>
	);
}

/** "Here 12 minutes ago", or that they haven't been since they were added. */
export function seen(m: Pick<MemberView, 'lastActiveAt' | 'addedAt'>, now: number): string {
	return m.lastActiveAt
		? `Here ${ago(m.lastActiveAt, now)}`
		: `Added ${day(m.addedAt, now)}, not here yet`;
}

export function ends(expiresAt: number | null, now: number): string {
	return expiresAt === null ? 'Never' : capital(until(expiresAt, now));
}

/** Someone limited to one file keeps it when their role changes, so each
 *  choice says what it gives with one file. Leaving Guest opens the project. */
function choicesFor(member: MemberView, roles: Roles) {
	if (member.scope !== 'artifact' || member.role === 'guest') return ROLE_CHOICES;
	return ROLE_CHOICES.map((c) =>
		c.id === 'guest'
			? c
			: { ...c, sub: roleSentence('They', { role: c.id, scope: 'artifact' }, roles) }
	);
}

export function RoleMenu({
	member,
	roles,
	disabled,
	onPick,
}: {
	member: MemberView;
	roles: Roles;
	disabled: boolean;
	onPick: (m: MemberView, r: MemberRole) => void;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<button
					type="button"
					disabled={disabled}
					className={CELL_MENU}
					aria-label={`${personName(member)}’s role: ${ROLE_NAMES[member.role]}`}
				>
					{ROLE_NAMES[member.role]} <ChevronDown aria-hidden className="h-3.5 w-3.5" />
				</button>
			</DropdownMenuTrigger>
			<ChoiceMenu
				value={member.role}
				options={choicesFor(member, roles)}
				onPick={(r) => onPick(member, r as MemberRole)}
			/>
		</DropdownMenu>
	);
}

/** A Guest gets one file and an end date; "Never" isn't offered. */
function GuestDialog({
	member,
	roles,
	busy,
	error,
	onClose,
	onPick,
}: {
	member: MemberView;
	roles: Roles;
	busy: boolean;
	error: string | null;
	onClose: () => void;
	onPick: (artifactPath: string, expiresAt: number) => void;
}) {
	const [path, setPath] = useState(member.artifactPath ?? '');
	const [days, setDays] = useState(7);
	const [tried, setTried] = useState(false);
	const ids = { path: useId(), ends: useId(), problem: useId() };
	const problem = tried ? filePathProblem(path) : null;
	const answers = oneFileAnswers('guest', roles);
	const checking = !roles.caps && !roles.failed;
	return (
		<Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
			<DialogContent data-state="members-guest" className={DIALOG}>
				<DialogHead title={`Make ${personName(member)} a Guest`}>
					A Guest opens one file, for a while. The project’s other files close to them at once.
				</DialogHead>
				<form
					onSubmit={(e) => {
						e.preventDefault();
						setTried(true);
						if (!filePathProblem(path)) onPick(path.trim(), Date.now() + days * DAY_MS);
					}}
				>
					<div className={DIALOG_BODY}>
						<div className="flex flex-col gap-1.5">
							<label htmlFor={ids.path} className={LABEL}>
								Which file
							</label>
							<input
								id={ids.path}
								value={path}
								spellCheck={false}
								onChange={(e) => setPath(e.target.value)}
								placeholder="reports/statement.md"
								aria-invalid={problem !== null}
								aria-describedby={problem ? ids.problem : undefined}
								className={cn(FIELD, 'font-mono text-xs')}
							/>
							{problem && (
								<p id={ids.problem} role="alert" className={FIELD_ERROR}>
									{problem}
								</p>
							)}
						</div>
						<div className="flex flex-col items-start gap-1.5">
							<label htmlFor={ids.ends} className={LABEL}>
								Access ends
							</label>
							<select
								id={ids.ends}
								value={days}
								onChange={(e) => setDays(Number(e.target.value))}
								className={SELECT}
							>
								{ENDS_CHOICES.filter((c) => c.days !== null).map((c) => (
									<option key={c.label} value={c.days ?? ''}>
										{c.label}
									</option>
								))}
							</select>
						</div>
						{answers && <p className="m-0 text-muted-foreground">{answers}</p>}
						{error && (
							<p role="alert" className={FIELD_ERROR}>
								{error}
							</p>
						)}
					</div>
					<DialogFoot>
						<PanelButton kind="quiet" disabled={busy} onClick={onClose}>
							Cancel
						</PanelButton>
						<PanelButton kind="primary" type="submit" disabled={busy || checking}>
							{busy ? 'Changing…' : 'Make Guest'}
						</PanelButton>
					</DialogFoot>
				</form>
			</DialogContent>
		</Dialog>
	);
}

function Invitations({
	list,
	data,
	name,
	disabled,
	onInviteAgain,
}: {
	list: Loaded<MembersList>;
	data: MembersList;
	name: string;
	disabled: boolean;
	onInviteAgain: ((i: InviteView) => void) | null;
}) {
	const now = useNow(30_000);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [said, setSaid] = useState('');
	const cancel = async (i: InviteView) => {
		const who = i.label ?? 'this link';
		setBusy(i.inviteId);
		setError(null);
		try {
			await accessInviteRevoke(i.inviteId);
			list.patch((l) => ({ ...l, invites: l.invites.filter((x) => x.inviteId !== i.inviteId) }));
			setSaid(i.state === 'pending' ? `The invitation for ${who} no longer works.` : 'Dismissed.');
		} catch (e) {
			setError(
				notDone(
					i.state === 'pending'
						? `The invitation for ${who} still works.`
						: `${capital(who)} wasn’t dismissed.`,
					parseAccessError(e)
				)
			);
		} finally {
			setBusy(null);
			void list.reload();
		}
	};
	return (
		<div className="flex flex-col gap-2">
			<SettingsCard title="Invited, not joined yet">
				{data.invites.map((i) => {
					const who = i.label ?? 'Someone with the link';
					const pending = i.state === 'pending' && i.expiresAt > now;
					const off = disabled || busy !== null;
					return (
						<PersonRow
							key={i.inviteId}
							data-invite={i.state}
							mark={<Initial name={who} />}
							title={who}
							action={
								pending ? (
									<PanelButton
										kind="outline"
										disabled={off}
										aria-label={`Cancel invitation for ${who}`}
										onClick={() => void cancel(i)}
									>
										Cancel invitation
									</PanelButton>
								) : (
									<>
										{onInviteAgain && (
											<PanelButton
												kind="outline"
												disabled={off}
												aria-label={`Invite ${who} again`}
												onClick={() => onInviteAgain(i)}
											>
												Invite again
											</PanelButton>
										)}
										<PanelButton
											kind="quiet"
											disabled={off}
											aria-label={`Dismiss ${who}`}
											onClick={() => void cancel(i)}
										>
											Dismiss
										</PanelButton>
									</>
								)
							}
						>
							{ROLE_NAMES[i.role]}, {lower(reach(i, name))}.{' '}
							{pending
								? `The link stops working ${until(i.expiresAt, now)}.`
								: `The link expired ${ago(i.expiresAt, now)} without being used.`}
						</PersonRow>
					);
				})}
			</SettingsCard>
			<p role="status" className="sr-only">
				{said}
			</p>
			{error && (
				<p role="alert" className={FIELD_ERROR}>
					{error}
				</p>
			)}
		</div>
	);
}
