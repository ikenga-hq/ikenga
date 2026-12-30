// G-ACCESS §9.1 — typed wrappers for the access surface (WP-74a). The shapes
// are normative (plans/shell-ux-rearchitecture/drafts/access-schema.md §9.1).
//
// On the desktop each `access_*` command proxies to the local daemon, the
// access store's only opener (P-20); in a browser the same names go over
// `/api/rpc`. `permission_decide` is served in-process on the desktop (§5.5).
//
// `RPC_REQUIREMENTS` is used only to DISABLE controls with a reason
// ("Needs approve — this device is set to Watch and instruct"); the daemon / broker
// decides (§1.5). Never treat these helpers as security.

import { invoke } from '@/lib/tauri-cmd';
import type { ArmClass, Cap, Role, Tier } from './caps.gen';
import { RPC_REQUIREMENTS } from './rpc-requirements.gen';
import { TIER_WORDS } from './words';

export type Via = 'session' | 'device' | 'operator';

export interface AccessStatus {
	tier: 't0' | 't1';
	store: 'ok' | 'degraded' | 'none';
	brokenAtSeq?: number;
	principal: { principalId: string; username: string; isAdmin: boolean };
	credential: { via: Via; deviceId: string | null; tier: Tier };
	caps: Cap[];
	adminStrength: boolean;
	publicUrl: string | null;
	/** `=== (tier === 't1')` (§4.5.5, Round 16). */
	sharingEnabled: boolean;
	/** Outside file links are on (T1 and the server's `--file-links`; box-files WP-15). Absent on older servers. */
	fileLinksEnabled?: boolean;
	share: null | {
		projectKey: string;
		projectName: string;
		ownerUsername: string;
		role: Role;
		scope: 'project' | 'artifact';
		artifactPath?: string;
	};
}

export interface DeviceView {
	deviceId: string;
	kind: 'host' | 'paired';
	name: string;
	platform: string | null;
	tier: Tier;
	pairedAt: number;
	lastSeenAt: number | null;
	lastSeenAddr: string | null;
	liveSockets: number;
	thisDevice: boolean;
}

export interface PairTicket {
	pairingId: string;
	/** `'K7P-42Q'` */
	code: string;
	expiresAt: number;
	pairUrl: string | null;
	qrPayload: string | null;
	/**
	 * The device cookie a device opening `pairUrl` gets carries `Secure`. A
	 * browser drops it over plain HTTP off loopback, so the sheet warns when
	 * `pairUrl` is `http://` and this is true (WP-74b review M1). False under
	 * `--insecure-cookie`, and on the T0 daemon when `pairUrl`'s host is a
	 * tailnet address (Round 19, DEC-R19-1). Absent on older daemons.
	 */
	cookieSecure?: boolean;
}

export interface PairRequest {
	pairingId: string;
	deviceName: string;
	platform: string | null;
	remoteAddr: string;
	askedAt: number;
	code: string;
	fingerprint: [string, string, string, string];
	/** `paused`: burned by the host-wide pause, which still lasts (§3.7). */
	state: 'awaiting_host' | 'burned' | 'paused';
	/** With `paused`: ms until pairing reopens. */
	retryAfterMs?: number | null;
}

export type RoutingMode = 'any_approve' | 'this_device';
export type PermissionDecision = 'allow_once' | 'deny';
export type AuditLocalKind =
	| 'app.locked'
	| 'app.unlocked'
	| 'vault.locked'
	| 'vault.unlocked'
	| 'permission.decided'
	| 'permission.refused'
	| 'key.used'
	| 'key.saved'
	| 'key.removed';

/** The closed error-code set (§9.1). RPC errors read `<code>: <message>`. */
export const ACCESS_ERROR_CODES = [
	'unauthenticated',
	'forbidden',
	'not_found',
	'conflict',
	'gone',
	'expired',
	'throttled',
	'invalid_request',
	'routing_refused',
	'owner_approval_required',
	'answer_in_terminal',
	'requires_t1',
	'served_by_broker',
	'audit_unavailable',
	'store_unavailable',
	'internal',
] as const;
export type AccessErrorCode = (typeof ACCESS_ERROR_CODES)[number];

/** Split an access error string into its code and message. */
export function parseAccessError(err: unknown): { code: AccessErrorCode | null; message: string } {
	const text = err instanceof Error ? err.message : String(err);
	const idx = text.indexOf(':');
	const head = idx >= 0 ? text.slice(0, idx).trim() : '';
	const code = (ACCESS_ERROR_CODES as readonly string[]).includes(head)
		? (head as AccessErrorCode)
		: null;
	return { code, message: code ? text.slice(idx + 1).trim() : text };
}

/** What `cmd` needs (§1.6); an unmapped command is `{all 7, owner}` (rule 2). */
export function requirementFor(cmd: string): { caps: readonly Cap[]; class: ArmClass } {
	return (
		RPC_REQUIREMENTS[cmd] ?? {
			caps: ['files', 'sessions', 'dispatch', 'approve', 'install', 'settings', 'secrets'],
			class: 'owner',
		}
	);
}

/** The caps `cmd` needs that `caps` lacks. */
export function missingCaps(cmd: string, caps: readonly Cap[]): Cap[] {
	const have = new Set(caps);
	return requirementFor(cmd).caps.filter((c) => !have.has(c));
}

/**
 * A disabled-control reason for `cmd` under `status`, or `null` when the
 * control may be enabled. UI copy only — never a security decision.
 */
export function disabledReason(cmd: string, status: AccessStatus): string | null {
	const req = requirementFor(cmd);
	if (req.class === 'operator' && status.credential.via !== 'operator') {
		return 'Only the host can do this';
	}
	if (req.class === 'owner' && status.share) {
		return 'Not available in a shared project';
	}
	const missing = missingCaps(cmd, status.caps);
	if (missing.length === 0) return null;
	const tier = TIER_WORDS[status.credential.tier].label;
	const where =
		status.credential.via === 'device' ? `this device is set to ${tier}` : `you have ${tier}`;
	return `Needs ${missing.join(' + ')} — ${where}`;
}

// ── devices (WP-74) ──────────────────────────────────────────────────────────

export const accessStatus = () => invoke<AccessStatus>('access_status', {});
export const accessDevicesList = () => invoke<DeviceView[]>('access_devices_list', {});
export const accessDeviceSetTier = (deviceId: string, tier: Tier) =>
	invoke<DeviceView>('access_device_set_tier', { deviceId, tier });
export const accessDeviceRevoke = (deviceId: string) =>
	invoke<Record<string, never>>('access_device_revoke', { deviceId });
export const accessPairBegin = (publicBase?: string) =>
	invoke<PairTicket>('access_pair_begin', publicBase ? { publicBase } : {});
export const accessPairCancel = (pairingId: string) =>
	invoke<Record<string, never>>('access_pair_cancel', { pairingId });
export const accessPairPending = () => invoke<PairRequest[]>('access_pair_pending', {});
export const accessPairDecide = (
	pairingId: string,
	decision: 'allow' | 'deny',
	tier?: Exclude<Tier, 'full'>
) =>
	invoke<{ device?: DeviceView }>('access_pair_decide', {
		pairingId,
		decision,
		...(tier ? { tier } : {}),
	});

// ── permission routing (WP-75) ───────────────────────────────────────────────

export const accessRoutingGet = () =>
	invoke<{ mode: RoutingMode; deviceId: string | null }>('access_routing_get', {});
export const accessRoutingSet = (mode: RoutingMode, deviceId?: string) =>
	invoke<{ mode: RoutingMode; deviceId: string | null }>('access_routing_set', {
		mode,
		...(deviceId ? { deviceId } : {}),
	});
export const permissionDecide = (notificationId: number, decision: PermissionDecision) =>
	invoke<{ resolved: true }>('permission_decide', { notificationId, decision });

// ── members, policies, invites, shares (WP-76) ───────────────────────────────

export const accessMembersList = (projectId: string) =>
	invoke<unknown>('access_members_list', { projectId });
export const accessMemberSetRole = (args: {
	projectId: string;
	principalId: string;
	role: Exclude<Role, 'owner'>;
	artifactPath?: string;
	expiresAt?: number;
}) => invoke<unknown>('access_member_set_role', args);
export const accessMemberRemove = (projectId: string, principalId: string) =>
	invoke<Record<string, never>>('access_member_remove', { projectId, principalId });
export const accessMemberRestore = (projectId: string, principalId: string) =>
	invoke<unknown>('access_member_restore', { projectId, principalId });
export const accessPolicyGet = (projectId: string) =>
	invoke<{
		matrix: Record<Role, Record<Cap, 'allowed' | 'withheld' | 'never'>>;
		ownerApprovalRequired: boolean;
	}>('access_policy_get', { projectId });
export const accessPolicySetCell = (
	projectId: string,
	role: Exclude<Role, 'owner'>,
	cap: Exclude<Cap, 'secrets'>,
	allowed: boolean
) => invoke<unknown>('access_policy_set_cell', { projectId, role, cap, allowed });
export const accessPolicySetOwnerApproval = (projectId: string, required: boolean) =>
	invoke<Record<string, never>>('access_policy_set_owner_approval', { projectId, required });
export const accessInviteIssue = (args: {
	projectId: string;
	mode: 'email' | 'link';
	inviteeLabel?: string;
	role: Exclude<Role, 'owner'>;
	scope: 'project' | 'artifact';
	artifactPath?: string;
	memberExpiresAt?: number;
}) =>
	invoke<{ inviteId: string; url: string; expiresAt: number; allowNewAccount: boolean }>(
		'access_invite_issue',
		args
	);
export const accessInviteRevoke = (inviteId: string) =>
	invoke<Record<string, never>>('access_invite_revoke', { inviteId });
export const accessSharesList = () => invoke<unknown[]>('access_shares_list', {});

// ── everyone on the server (its owner only) ──────────────────────────────────

/** `ended` from the People page; `off` on the server itself, which only
 *  whoever runs it can undo. */
export interface ServerPerson {
	principalId: string;
	username: string;
	isAdmin: boolean;
	isYou: boolean;
	state: 'on' | 'ended' | 'off';
	endedAt: number | null;
	endedBy: string | null;
	/** The parts of an ending that can fail, with `ended`: everything of theirs
	 *  was seen to stop, */
	workStopped: boolean;
	/** none of their own keys and AI sign-ins is left on the server, */
	keysRemoved: boolean;
	removed: { savedKeys: number; givenKeys: number; signIns: string[] };
	/** and none of their scheduled agents is on. How many were. */
	agentsOff: boolean;
	agents: number;
	devices: number;
	pendingInvites: number;
	/** That work now. */
	outsideLinks: number;
	/** That stopped with an ending, and stay so. */
	pausedLinks: number;
	sharedProjects: { projectId: string; name: string; people: string[] }[];
	/** With `ended`: what is left for the owner to do. */
	leaving: { total: number; left: number } | null;
	/** With `ended`: the owner had their files deleted. */
	filesDeleted: boolean;
}

export type LeavingAnswer = 'done' | 'not_needed';

/** One thing the owner does after somebody's access has ended. */
export interface LeavingItem {
	/** A key set for everyone, a key that was set for their account, a file that
	 *  may hold a key and went to a new owner, a service Ikenga knows by name,
	 *  or a place the owner wrote down. */
	kind: 'everyone' | 'account' | 'file' | 'service' | 'own';
	name: string;
	/** `null`: still to do. */
	answer: LeavingAnswer | null;
	answeredAt: number | null;
	answeredBy: string | null;
}

export interface LeavingPerson {
	person: ServerPerson;
	/** `keysKnown`: the names of the keys set for their account could be read. */
	list: { items: LeavingItem[]; keysKnown: boolean } | null;
}

export const accessPeopleList = () => invoke<{ people: ServerPerson[] }>('access_people_list', {});
/** For somebody whose access has ended, tries again what wasn't done. */
export const accessPeopleEnd = (principalId: string) =>
	invoke<ServerPerson>('access_people_end', { principalId });
/** The password they had is gone: they sign in with this one. */
export const accessPeopleRestore = (principalId: string, password: string) =>
	invoke<ServerPerson>('access_people_restore', { principalId, password });
export const accessPeopleLeaving = (principalId: string) =>
	invoke<LeavingPerson>('access_people_leaving', { principalId });
/** `null` opens it again. */
export const accessPeopleLeavingAnswer = (
	principalId: string,
	kind: LeavingItem['kind'],
	name: string,
	answer: LeavingAnswer | null
) => invoke<LeavingPerson>('access_people_leaving_answer', { principalId, kind, name, answer });
/** A place of the owner's own: on this list, and on the next person's. */
export const accessPeopleLeavingAdd = (principalId: string, name: string) =>
	invoke<LeavingPerson>('access_people_leaving_add', { principalId, name });
export const accessPeopleLeavingRemove = (principalId: string, name: string) =>
	invoke<LeavingPerson>('access_people_leaving_remove', { principalId, name });

export interface PersonName {
	principalId: string;
	username: string;
}

/** A project of somebody whose access has ended. */
export interface HandoverProject {
	projectId: string;
	name: string;
	/** `kept`: it stays where it is, closed. `done`: somebody else has it now. */
	state: 'open' | 'kept' | 'offered' | 'copying' | 'done';
	/** Who it is offered to, being copied to, or with now. */
	to: PersonName | null;
	/** Its id among the new owner's projects. */
	toProject: string | null;
	offeredAt: number | null;
	doneAt: number | null;
	/** Said no to the last offer. */
	declinedBy: string | null;
	/** Why the last copy didn't work. */
	problem: string | null;
	copied: number | null;
	/** 0 until it has been measured. */
	total: number | null;
	/** Conversations that can go on with the new owner, and that can't. */
	goingOn: number | null;
	readOnly: number | null;
	/** Who works in it, besides the one who left. */
	people: PersonName[];
}

export interface Handover {
	projects: HandoverProject[];
	/** `false`: the list couldn't be read just now, so some may be missing. */
	known: boolean;
	/** Everybody with access to this server. */
	candidates: PersonName[];
}

export interface HandoverLook {
	bytes: number;
	files: number;
	/** Files that may hold a key, by name. Never what is in them. */
	keyFiles: string[];
	moreKeyFiles: boolean;
	/** `false`: part of its Git history is kept outside the project. */
	wholeGit: boolean | null;
}

/** A project that somebody asks you to take over. */
export interface ProjectOffer {
	id: string;
	name: string;
	from: string;
	offeredBy: string;
	offeredAt: number;
	/** `done` for a day after it has arrived. */
	state: 'offered' | 'copying' | 'done';
	projectId: string | null;
	copied: number | null;
	total: number | null;
}

export const accessPeopleHandover = (principalId: string) =>
	invoke<Handover>('access_people_handover', { principalId });
export const accessPeopleHandoverLook = (principalId: string, projectId: string) =>
	invoke<HandoverLook>('access_people_handover_look', { principalId, projectId });
/** Offers it to `to`, or starts to copy it when that is you. */
export const accessPeopleHandoverStart = (principalId: string, projectId: string, to: string) =>
	invoke<Handover>('access_people_handover_start', { principalId, projectId, to });
export const accessPeopleHandoverCancel = (principalId: string, projectId: string) =>
	invoke<Handover>('access_people_handover_cancel', { principalId, projectId });
export const accessPeopleHandoverKeep = (principalId: string, projectId: string, keep: boolean) =>
	invoke<Handover>('access_people_handover_keep', { principalId, projectId, keep });

export interface Amount {
	files: number;
	bytes: number;
}

/** What somebody who left still has on the server, by how much, never what. */
export interface KeptFiles {
	endedAt: number;
	/** When Ikenga asks what to do with them. `null`: the owner decides when. */
	askAt: number | null;
	/** It is time to decide. */
	due: boolean;
	/** They can't be deleted before this. */
	deleteFrom: number;
	/** Who chose how long they are kept, when somebody did. */
	keptBy: string | null;
	/** `null` once they are given up, or when they couldn't be read. */
	there: {
		projects: Amount;
		outside: Amount;
		/** Conversations and settings, which Ikenga keeps for them. */
		records: Amount;
		/** Projects in a folder somewhere else on the server: never touched. */
		elsewhere: number;
	} | null;
	/** Why they can't be deleted from here, whatever the owner says. */
	trouble: string | null;
	deletingAt: number | null;
	deletedBy: string | null;
	deletedAt: number | null;
	/** What was given up. */
	gone: Amount | null;
	/** Why deleting them didn't finish. */
	problem: string | null;
}

export const accessPeopleFiles = (principalId: string) =>
	invoke<KeptFiles>('access_people_files', { principalId });
/** Ikenga asks again after `days`, or never with `null`. */
export const accessPeopleFilesKeep = (principalId: string, days: 30 | 90 | null) =>
	invoke<KeptFiles>('access_people_files_keep', { principalId, days });
/** Deletes them for good, or tries again when that didn't finish. */
export const accessPeopleFilesDelete = (principalId: string) =>
	invoke<KeptFiles>('access_people_files_delete', { principalId });

export const accessPeopleOffers = () =>
	invoke<{ offers: ProjectOffer[] }>('access_people_offers', {});
export const accessPeopleOfferAnswer = (id: string, take: boolean) =>
	invoke<{ offers: ProjectOffer[] }>('access_people_offer_answer', { id, take });

// ── outside file links (box-files WP-15 / WP-17) ─────────────────────────────

export type FileLinkPreviewKind = 'pdf' | 'image' | 'text' | 'none';
/** `paused`: its owner's access to the server ended. */
export type FileLinkState = 'live' | 'expired' | 'revoked' | 'locked' | 'paused';

export interface FileLinkView {
	linkId: string;
	name: string;
	path: string;
	previewKind: FileLinkPreviewKind;
	createdAt: number;
	/** Unix ms; `null` = never. */
	expiresAt: number | null;
	revokedAt: number | null;
	revokedReason: 'owner' | 'admin' | null;
	hasPasscode: boolean;
	lockedUntil: number | null;
	openCount: number;
	downloadCount: number;
	firstOpenedAt: number | null;
	lastOpenedAt: number | null;
	state: FileLinkState;
}

/** The admin list adds whose link it is. */
export interface AdminFileLinkView extends FileLinkView {
	ownerPrincipalId: string;
	ownerUsername: string | null;
}

export interface FileLinkCreated {
	linkId: string;
	/** The only copy of the token: shown once, never again. */
	url: string;
	name: string;
	size: number;
	previewKind: FileLinkPreviewKind;
	expiresAt: number | null;
	hasPasscode: boolean;
}

export const accessFileLinkCreate = (args: {
	/** Absolute path of the file on the server. */
	path: string;
	/** 1..=365; omit with `never` for the 7-day default. */
	expiresInDays?: number;
	never?: true;
	passcode?: string;
}) => invoke<FileLinkCreated>('access_file_link_create', args);
export const accessFileLinksList = () =>
	invoke<{ links: FileLinkView[] }>('access_file_links_list', {});
export const accessFileLinkRevoke = (linkId: string) =>
	invoke<{ revoked: true }>('access_file_link_revoke', { linkId });
export const accessFileLinksAdminList = (
	args: { ownerPrincipalId?: string; includeEnded?: boolean } = {}
) => invoke<{ links: AdminFileLinkView[] }>('access_file_links_admin_list', args);
export const accessFileLinkAdminRevoke = (
	target: { linkId: string } | { ownerPrincipalId: string }
) => invoke<{ revoked: number }>('access_file_link_admin_revoke', target);

// ── audit (WP-77) ────────────────────────────────────────────────────────────

export interface AuditFilter {
	who?: string;
	device?: string;
	category?: 'permission' | 'dispatch' | 'access' | 'pairing' | 'people';
	/** One kind, or every kind about saved keys. */
	kind?: 'key.*' | (string & {});
	q?: string;
	projectKey?: string;
}

export const accessAuditList = (filter: AuditFilter, before?: number, limit?: number) =>
	invoke<{ rows: unknown[]; nextBefore: number | null }>('access_audit_list', {
		filter,
		...(before !== undefined ? { before } : {}),
		...(limit !== undefined ? { limit } : {}),
	});
export const accessAuditVerify = () =>
	invoke<{ ok: boolean; rows: number; headHash: string; brokenAtSeq?: number }>(
		'access_audit_verify',
		{}
	);
export const accessAuditExport = (filter: AuditFilter, destPath?: string) =>
	invoke<{ path: string } | { jsonl: string; truncated: boolean }>('access_audit_export', {
		filter,
		...(destPath ? { destPath } : {}),
	});
export const accessAuditRecordLocal = (kind: AuditLocalKind, target: string, detail?: unknown) =>
	invoke<Record<string, never>>('access_audit_record_local', {
		kind,
		target,
		...(detail !== undefined ? { detail } : {}),
	});
export const accessAuditReseal = (ackSeq: number) =>
	invoke<Record<string, never>>('access_audit_reseal', { ackSeq });

// ── keys: the Access page ────────────────────────────────────────────────────

/** Where a saved key is kept. `none`: saved before keys had a place.
 *  `account`: an administrator set it on the server, for one person. */
export type KeyPlace = 'workspace' | 'project' | 'package' | 'none' | 'account';

export interface SavedKey {
	name: string;
	scope: KeyPlace;
	/** The project's or the package's id. */
	scopeId: string | null;
}

/** How a package gets a key: on its web requests, on its page, when its
 *  program starts, or for conversations that Ikenga runs. */
export type KeyWay = 'call' | 'page' | 'start' | 'conversation';

export interface KeyAsk {
	key: string;
	way: KeyWay;
	/** `untrusted`: only packages that are built in or signed get keys this
	 *  way. `undeclared`: its own permissions leave the key out. `notHere`: on
	 *  a server, where only a package's own program gets keys, and it has none. */
	state: 'can' | 'missing' | 'untrusted' | 'undeclared' | 'notHere';
	from: SavedKey | null;
}

export interface PackageAccess {
	id: string;
	name: string;
	projectId: string | null;
	asks: KeyAsk[];
	/** Key names or patterns it lists, with no way to get them. */
	mentions: string[];
}

export interface AgentAccess {
	name: string;
	projects: number;
}

export interface AccessOverview {
	keys: SavedKey[];
	/** The secrets are locked, so nothing can use a key until they aren't. */
	locked: boolean;
	packages: PackageAccess[];
	/** Ids of installed packages that couldn't be read. */
	unread: string[];
	agents: AgentAccess[];
}

/** A key an administrator set on the server: for everyone, or one account. */
export interface OrgKey {
	name: string;
	reach: 'everyone' | 'account';
	personId: string | null;
}

export interface PersonAccess {
	id: string;
	name: string;
	me: boolean;
	/** The account is turned off. */
	disabled: boolean;
	agents: AgentAccess[];
	/** When their part of the server last said which agents they have. */
	agentsSeenAt: number | null;
	/** Their part runs with other keys than the ones set now. `null`: can't
	 *  tell. */
	restartNeeded: boolean | null;
	/** Your own only. */
	packages: PackageAccess[] | null;
}

/** The answer of a server with accounts. */
export interface ServerAccess {
	server: true;
	/** `own`: only what is about the caller. */
	view: 'all' | 'own';
	keys: OrgKey[];
	/** The caller's own saved keys. `null`: locked, or they can't be read. */
	ownKeys: SavedKey[] | null;
	people: PersonAccess[];
	/** Lists of keys that are there but can't be read. */
	unreadable: Array<{ reach: 'everyone' | 'account'; personId: string | null }>;
}

/** When a key was last given out, for each package that got it (`null`: not
 *  a package). */
export interface KeyLastUse {
	key: string;
	scope: KeyPlace;
	scopeId: string | null;
	package: string | null;
	/** Whose key it was, for one that was set for a person. */
	personId?: string | null;
	atMs: number;
}

/** Names of keys and who can use them, never a value. A computer of one's own
 *  answers in its app only (`requires_t1` in a browser). */
export const accessOverview = () => invoke<AccessOverview | ServerAccess>('access_overview', {});
/** Your own key entries, newest first. `last` comes with the first page. */
export const accessKeyLog = (before?: number, limit?: number) =>
	invoke<{ rows: unknown[]; nextBefore: number | null; last: KeyLastUse[] }>('access_key_log', {
		...(before !== undefined ? { before } : {}),
		...(limit !== undefined ? { limit } : {}),
	});

// ── push (plans/pwa S2 §7) ───────────────────────────────────────────────────
//
// Browser-only: the desktop never registers a service worker, so these arms
// are daemon-only (`server/parity.rs`). Called from `src/lib/pwa/push-client.ts`,
// never from components directly.

/** Every kind a push can carry (W3). `test` is never selectable. */
export type PushKind =
	'permission' | 'run_finished' | 'run_failed' | 'run_cancelled' | 'invite' | 'pairing' | 'update';

export type PushConfig =
	| {
			enabled: true;
			/** `applicationServerKey`, base64url. */
			publicKey: string;
			keyId: string;
			/** The kinds this credential may receive. */
			kinds: PushKind[];
	  }
	| { enabled: false; reason?: string };

export interface PushSubscriptionView {
	subId: string;
	label: string | null;
	via: 'device' | 'session' | 'operator';
	deviceId: string | null;
	/** The push service's host only — never the endpoint path. */
	endpointHost: string;
	kinds: PushKind[];
	createdAt: number;
	lastSuccessAt: number | null;
	thisDevice: boolean;
}

export const accessPushConfig = () => invoke<PushConfig>('access_push_config', {});
export const accessPushSubscribe = (args: {
	endpoint: string;
	keys: { p256dh: string; auth: string };
	kinds?: PushKind[];
	label?: string;
}) => invoke<{ subId: string }>('access_push_subscribe', args);
export const accessPushUpdate = (subId: string, kinds: PushKind[]) =>
	invoke<{ kinds: PushKind[] }>('access_push_update', { subId, kinds });
export const accessPushUnsubscribe = (target: { subId: string } | { endpoint: string }) =>
	invoke<{ removed: number }>('access_push_unsubscribe', target);
export const accessPushList = () => invoke<PushSubscriptionView[]>('access_push_list', {});
export const accessPushTest = (subId: string) =>
	invoke<{ queued: true }>('access_push_test', { subId });
