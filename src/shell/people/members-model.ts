// People on a project: what the server lists (G-ACCESS §9.1), who may invite,
// and the words for each. The server decides; this only says why a control
// isn't offered.

import { useMemo } from 'react';

import type { Cap, Role } from '@/lib/access/caps.gen';
import {
	type AccessStatus,
	accessMembersList,
	accessPolicyGet,
	accessStatus,
} from '@/lib/access/client';
import { projectAccess, ROLE_NAMES } from '@/lib/access/words';
import { useShellStore } from '@/lib/shell/shell-store';
import { currentShare } from '@/lib/transport';
import { isT1Session } from '@/lib/transport/t1-session';

import { type Loaded, useLoaded } from './use-loaded';

export type MemberRole = Exclude<Role, 'owner'>;

/** `access_members_list`'s `MemberView`. */
export interface MemberView {
	principalId: string;
	username: string | null;
	role: MemberRole;
	scope: 'project' | 'artifact';
	artifactPath: string | null;
	expiresAt: number | null;
	addedAt: number;
	lastActiveAt: number | null;
	weeklySpendCapCents: number | null;
}

/** `access_members_list`'s `InviteView`. */
export interface InviteView {
	inviteId: string;
	label: string | null;
	mode: 'email' | 'link';
	role: MemberRole;
	scope: 'project' | 'artifact';
	artifactPath: string | null;
	issuedAt: number;
	issuedBy: string;
	expiresAt: number;
	memberExpiresAt: number | null;
	allowNewAccount: boolean;
	state: 'pending' | 'expired';
}

export interface MembersList {
	projectKey: string;
	projectName: string | null;
	owner: { principalId: string; username: string | null };
	counts: { members: number; pendingInvites: number };
	members: MemberView[];
	invites: InviteView[];
}

export type AccessTier = 't0' | 't1';

/** One person (the desktop, or a server for one), or a server with accounts. */
export function tierOf(status: AccessStatus | null): AccessTier {
	if (status) return status.tier;
	return isT1Session() ? 't1' : 't0';
}

export const ROLE_CHOICES: ReadonlyArray<{ id: MemberRole; label: string; sub: string }> = [
	{
		id: 'operator',
		label: ROLE_NAMES.operator,
		sub: 'Reads and changes files, watches sessions, answers requests',
	},
	{ id: 'reviewer', label: ROLE_NAMES.reviewer, sub: 'Reads files and sessions, and comments' },
	{ id: 'guest', label: ROLE_NAMES.guest, sub: 'Sees one file, for a while' },
];

export const SOLO_DISABLED_REASON = 'Inviting people needs an Ikenga server.';
/** Sharing is confined to the project's folder, so a project without one, the
 *  built-in Default, can't be shared. The server answers the same. */
export const NO_FOLDER_REASON =
	'This project has no folder, so it can’t be shared. Open a folder as a project and share that.';

export function personName(m: Pick<MemberView, 'username' | 'principalId'>): string {
	return m.username ?? `Account ${m.principalId.slice(0, 8)}`;
}

/** "All of royalti-co", or the one file. */
export function reach(m: Pick<MemberView, 'scope' | 'artifactPath'>, projectName: string): string {
	return m.scope === 'artifact' ? (m.artifactPath ?? 'One file') : `All of ${projectName}`;
}

/** What this person's role gives them here. For one file it says only what
 *  the file gives. */
export function roleSentence(
	who: string,
	m: { role: MemberRole; scope: 'project' | 'artifact' },
	caps: readonly Cap[]
): string {
	if (m.scope === 'artifact') return `${who} can open this one file and comment on it.`;
	const { can, cannot } = projectAccess(caps);
	return `${who} ${can ? `can ${can}` : 'can’t open anything yet'}. ${who} can’t ${cannot}.`;
}

export function useAccessStatus(): {
	status: AccessStatus | null;
	tier: AccessTier;
	loaded: boolean;
	read: Loaded<AccessStatus>;
} {
	const read = useLoaded('status', accessStatus);
	return {
		status: read.data,
		tier: tierOf(read.data),
		loaded: read.data !== null || read.error !== null,
		read,
	};
}

/** The project these pages are about: the share's in share mode, else the
 *  open one. `hasFolder` is false only for a project known to have none. */
export function useTabProject(): { projectId: string; projectName: string; hasFolder: boolean } {
	const activeProjectId = useShellStore((s) => s.activeProjectId);
	const projects = useShellStore((s) => s.projects);
	const share = currentShare();
	if (share) return { projectId: share.projectId, projectName: share.projectName, hasFolder: true };
	const id = activeProjectId || 'default';
	const p = projects.find((x) => x.id === id);
	return {
		projectId: id,
		projectName: p?.display_name ?? id,
		hasFolder: p ? Boolean(p.root_path?.trim()) : true,
	};
}

/** Why inviting isn't offered, or `null`. One computer is decided first. */
export function shareDisabledReason(f: {
	tier: AccessTier;
	adminStrength: boolean | null;
	shareRole: MemberRole | null;
	inShare: boolean;
	hasFolder: boolean;
}): string | null {
	if (f.tier === 't0') return SOLO_DISABLED_REASON;
	if (f.adminStrength === false)
		return 'Sign in with your password, or use a device with full control.';
	if (f.inShare && f.shareRole !== 'operator')
		return 'Only the owner and operators can invite people.';
	if (!f.inShare && !f.hasFolder) return NO_FOLDER_REASON;
	return null;
}

export function useMembersList(projectId: string, enabled: boolean): Loaded<MembersList> {
	return useLoaded(
		enabled ? projectId : null,
		() => accessMembersList(projectId) as Promise<MembersList>
	);
}

/** What each role may do in this project. `null` while it isn't known, so
 *  nothing claims the usual permissions for a project that changed them. */
export function useRoleCaps(projectId: string | null): ((role: MemberRole) => Cap[]) | null {
	const policy = useLoaded(projectId, () => accessPolicyGet(projectId ?? ''));
	return useMemo(() => {
		const matrix = policy.data?.matrix;
		if (!matrix) return null;
		return (role) =>
			(Object.entries(matrix[role]) as [Cap, string][])
				.filter(([, v]) => v === 'allowed')
				.map(([c]) => c);
	}, [policy.data]);
}

/** A path inside the project, or what is wrong with it. */
export function filePathProblem(path: string): string | null {
	const p = path.trim();
	if (!p) return 'Which file? Give its path inside the project.';
	if (p.startsWith('/') || p.split('/').includes('..') || p.includes('\\')) {
		return 'Give the path from the project’s folder, such as reports/statement.md.';
	}
	return null;
}

export const DAY_MS = 86_400_000;

/** When someone's access can end; `null` is never. */
export const ENDS_CHOICES: ReadonlyArray<{ days: number | null; label: string }> = [
	{ days: 1, label: 'In 1 day' },
	{ days: 7, label: 'In 7 days' },
	{ days: 30, label: 'In 30 days' },
	{ days: null, label: 'Never' },
];
