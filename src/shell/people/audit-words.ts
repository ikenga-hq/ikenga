// The audit log in words: one sentence for each kind of entry, who did it and
// from where. The kinds are Rust's (`access::audit::KINDS`), and the test reads
// that list, so a new kind without words fails.
//
// A sentence says only what the entry holds. Where an entry can't tell, the
// words don't guess: a wrong password was typed by someone, not by the owner of
// the account.

import type { Cap, Tier } from '@/lib/access/caps.gen';
import { CAP_WORDS, ROLE_NAMES, TIER_WORDS } from '@/lib/access/words';
import { AI_SERVICES, type AiService } from '@/lib/ai-accounts';
import { grantWords } from '@/lib/services';
import { amount } from '@/lib/spending';
import type { AiProvider, ServiceGrant } from '@/lib/tauri-cmd';
import { formatBytes } from '@/shell/backup/words';

import type { AuditRow } from './audit-model';
import { removedWords } from './removed-words';
import { clock, day } from './when';

/** What happened, and the name, path or request it was about. */
export interface Said {
	what: string;
	about?: string;
}

type Say = (r: AuditRow) => string | Said;

const text = (r: AuditRow, key: string): string | null => {
	const v = r.detail?.[key];
	return typeof v === 'string' && v ? v : null;
};
const num = (r: AuditRow, key: string): number | null => {
	const v = r.detail?.[key];
	return typeof v === 'number' ? v : null;
};
const own = <T>(words: Readonly<Record<string, T>>, key: string | null): T | null =>
	key !== null && Object.hasOwn(words, key) ? words[key] : null;

const role = (r: AuditRow, key: string) => own(ROLE_NAMES, text(r, key));
const may = (r: AuditRow, key: string) =>
	own<(typeof TIER_WORDS)[Tier]>(TIER_WORDS, text(r, key))?.may ?? null;
const asA = (name: string | null) =>
	name ? ` as ${/^[AEIOU]/.test(name) ? 'an' : 'a'} ${name}` : '';

const shortId = (id: string) => id.slice(0, 8);
const device = (r: AuditRow) => r.target ?? r.subjectDeviceName ?? 'a device';
/** `target` may go on with " → Role"; the role has its own place. */
const person = (r: AuditRow) => r.subjectName ?? r.target?.split(' → ')[0] ?? 'someone';
/** The same at the start of a sentence. A username keeps its own letters. */
const starts = (r: AuditRow) => (r.subjectName || r.target ? person(r) : 'Someone');
const account = (r: AuditRow) =>
	r.subjectName ??
	text(r, 'username_tried') ??
	(r.subjectPrincipalId ? `account ${shortId(r.subjectPrincipalId)}` : 'an account');
const file = (r: AuditRow) => text(r, 'name') ?? 'a file';
const oneFile = (r: AuditRow) => (text(r, 'scope') === 'artifact' ? ', for one file' : '');

/** "Claude wants to use Bash": who asks, and for what. */
const ASKS = /^(.+) wants to use (.+)$/s;

function answered(r: AuditRow): Said {
	const denied = text(r, 'decision') === 'deny';
	const asks = r.target?.match(ASKS);
	if (asks) {
		const [, who, tool] = asks;
		return { what: denied ? `Didn’t let ${who} use ${tool}` : `Let ${who} use ${tool}` };
	}
	return {
		what: denied ? 'Refused a request' : 'Allowed a request',
		about: r.target ?? undefined,
	};
}

/** Nobody was refused by a person here: the request ended without an answer,
 *  or an answer wasn't accepted. */
function unanswered(r: AuditRow): Said {
	const about = r.target ?? undefined;
	switch (text(r, 'outcome') ?? text(r, 'reason')) {
		case 'timed_out':
			return { what: 'Nobody answered a request in time', about };
		case 'terminal_ended':
			return { what: 'A request ended with its terminal, unanswered', about };
		case 'hook_disconnected':
			return { what: 'A request ended before anyone answered', about };
		case 'held_table_full':
			return { what: 'Too many requests were waiting, so one couldn’t be answered here', about };
		case 'expired:restart':
			return { what: 'A request ended unanswered when Ikenga restarted', about };
		case 'routing_refused':
			return { what: 'An answer wasn’t accepted: another device answers requests', about };
		case 'owner_approval_required':
			return { what: 'An answer wasn’t accepted: only the owner may give it', about };
		case 'forbidden':
			return { what: 'An answer wasn’t accepted: not allowed to answer requests', about };
		default:
			return { what: 'An answer to a request didn’t take effect', about };
	}
}

function pairingFailed(r: AuditRow): string {
	switch (text(r, 'reason')) {
		case 'wrong_code':
			return 'A wrong pairing code was typed';
		case 'second_hello':
			return 'A second device tried to use the same pairing code';
		case 'expired':
			return 'A pairing ran out of time';
		case 'throttled':
			return r.remoteAddr
				? 'Pairing failed too often from one address, so it has to wait'
				: 'Pairing failed too often, so it was paused for every device';
		default:
			return 'Pairing failed';
	}
}

function deviceRemoved(r: AuditRow): string {
	switch (text(r, 'reason')) {
		case 'undelivered':
			return `Removed ${device(r)}: it never received its access`;
		case 'sessions_revoked':
			return `Removed ${device(r)}, because the account was signed out everywhere`;
		default:
			return `Removed ${device(r)}`;
	}
}

function roleChanged(r: AuditRow): string {
	const [from, to] = [role(r, 'from'), role(r, 'to')];
	if (from && to && from !== to) return `Changed ${person(r)} from ${from} to ${to}`;
	return `Changed what ${person(r)} may open, or until when`;
}

function inviteMade(r: AuditRow): string {
	const label = r.target?.replace(/ · [a-z]+$/, '');
	const whom = label && label !== 'link' ? ` for ${label}` : '';
	const as = role(r, 'role');
	return `Made an invite${whom}${as ? `: ${as}` : ''}${oneFile(r)}`;
}

function inviteEnded(r: AuditRow): string {
	const whom = r.target && r.target !== 'link' ? ` for ${r.target}` : '';
	return text(r, 'reason') === 'dismissed'
		? `Cleared an expired invite${whom}`
		: `Cancelled the invite${whom}`;
}

function roleAllows(r: AuditRow): string {
	const who = role(r, 'role') ?? 'A role';
	const cap = own<(typeof CAP_WORDS)[Cap]>(CAP_WORDS, text(r, 'cap'));
	if (!cap) return `Changed what ${who} allows`;
	return `Turned ${r.detail?.allowed === true ? 'on' : 'off'} “${cap.label}” for ${who}`;
}

function wrongSignIn(r: AuditRow): string {
	const who = account(r);
	if (text(r, 'via') === 'password_change')
		return `A wrong current password was typed while changing it for ${who}`;
	switch (text(r, 'reason')) {
		case 'bad_password':
			return `A wrong password was typed for ${who}`;
		case 'unknown_user':
			return `Someone tried to sign in as ${who}, which isn’t an account`;
		case 'no_password':
			return `Someone tried to sign in as ${who}, which has no password yet`;
		case 'disabled':
			return `Someone tried to sign in as ${who}, which is turned off`;
		default:
			return `A sign-in as ${who} failed`;
	}
}

function senderKeys(r: AuditRow): Said {
	const verb =
		{ set: 'Saved', clear: 'Removed', test: 'Tested' }[
			(text(r, 'action') ?? '').replace(/^vault\./, '')
		] ?? 'Changed';
	const failed = text(r, 'result') !== 'ok';
	return {
		what: failed
			? `${verb === 'Tested' ? 'Tested' : 'Tried to change'} keys for sending. It failed`
			: `${verb} keys for sending`,
		about: text(r, 'group') ?? undefined,
	};
}

/** The commands of `access::audit::sent`. Typing in an open terminal or
 *  conversation has no command. */
const SENT: Readonly<Record<string, string>> = {
	pty_write: 'Typed in a terminal',
	terminal_say: 'Sent a message to a terminal',
	pty_spawn: 'Started a program in a terminal',
	comment_route: 'Sent a comment to an agent',
	chi_run: 'Started a run',
	chi_resume: 'Sent a message to a run',
	seats_fill: 'Started a run',
	seats_resume: 'Sent a message to a run',
	seats_queue: 'Left a message for a run to take up later',
	action_exec: 'Ran an action',
	agent_ops_run_now: 'Started a scheduled job',
};

function sent(r: AuditRow): Said {
	const cmd = text(r, 'cmd');
	const what =
		own(SENT, cmd) ??
		(r.target?.startsWith('chat') ? 'Wrote in a conversation' : 'Typed in a terminal');
	// An action and a job have names; a terminal and a run only have ids.
	const named = cmd === 'action_exec' || cmd === 'agent_ops_run_now';
	return { what, about: named ? r.target?.split(' · ')[1] : undefined };
}

const keyName = (r: AuditRow) => r.target ?? 'a key';
const savedKeys = (r: AuditRow) => {
	const n = num(r, 'count');
	return n === null ? 'saved keys' : `${n} saved ${n === 1 ? 'key' : 'keys'}`;
};

/** How a key was given out. The package is under it, by its id: this page
 *  doesn't know the names of packages. */
function keyUsed(r: AuditRow): Said {
	const key = keyName(r);
	const about = text(r, 'package') ?? undefined;
	const site = text(r, 'site');
	switch (text(r, 'how')) {
		case 'call':
			return { what: `Added ${key} to a request${site ? ` to ${site}` : ''}`, about };
		case 'page':
			return { what: `Gave ${key} to a package’s page`, about };
		case 'start':
			if (text(r, 'scope') === 'account') {
				return { what: `Gave ${key} to ${r.subjectName ?? 'someone'}’s Ikenga when it started` };
			}
			return { what: `Gave ${key} to a package when it started`, about };
		case 'conversation':
			return { what: `Used ${key} for a conversation`, about };
		case 'program':
			return { what: `Gave ${key} to a program that asked for it` };
		case 'app':
			return { what: `Used ${key} in Ikenga’s own window` };
		case 'backup':
			return { what: `Put ${savedKeys(r)} in a backup` };
		default:
			return { what: `Used ${key}`, about };
	}
}

function keyChanged(r: AuditRow, verb: 'Saved' | 'Removed'): Said {
	if (text(r, 'how') === 'restore') return { what: `Brought back ${savedKeys(r)} from a backup` };
	const by = text(r, 'how') === 'program' ? ', as a program asked' : '';
	return {
		what: `${verb} ${keyName(r)}${by}`,
		about: text(r, 'scope') === 'package' ? (text(r, 'scope_id') ?? undefined) : undefined,
	};
}

/** Noticed when Ikenga started, so it says how it is now. */
function keyListChanged(r: AuditRow): Said {
	const whom = text(r, 'scope') === 'everyone' ? 'everyone' : (r.subjectName ?? 'someone');
	const is = text(r, 'how') === 'removed' ? 'is no longer' : 'is now';
	return { what: `${r.target ?? 'A key'} ${is} set for ${whom}` };
}

const at = (r: AuditRow, key: string) => {
	const n = num(r, key);
	return n === null ? '' : ` at entry ${n}`;
};

/** Whose limit: an agent is the entry's `target`, a person its subject. */
const spender = (r: AuditRow) =>
	text(r, 'scope') === 'agent' ? (r.target ?? 'an agent') : person(r);

function limitChanged(r: AuditRow): string {
	const whose =
		r.detail?.everyone === true
			? text(r, 'scope') === 'agent'
				? 'each agent'
				: 'each person'
			: spender(r);
	const usd = num(r, 'to');
	if (usd !== null) return `Set the spending limit for ${whose} to ${amount(usd)} a month`;
	switch (text(r, 'to')) {
		case 'none':
			return `Took away the spending limit for ${whose}`;
		case 'default':
			return `Put ${whose} back on the default spending limit`;
		default:
			return `Changed the spending limit for ${whose}`;
	}
}

function keysRemoved(r: AuditRow): string {
	const signIns = r.detail?.signIns;
	const what = removedWords({
		savedKeys: num(r, 'savedKeys') ?? 0,
		givenKeys: num(r, 'givenKeys') ?? 0,
		signIns: Array.isArray(signIns) ? signIns.filter((s) => typeof s === 'string') : [],
	});
	return `Removed ${what ?? 'the keys and AI sign-ins'} of ${account(r)} from this server`;
}

const githubKey = (r: AuditRow): string | undefined => {
	const last4 = text(r, 'last4');
	return [text(r, 'account'), last4 && `ends in ${last4}`].filter(Boolean).join(', ') || undefined;
};

/** What somebody may do on GitHub, before or after a change. */
function grant(r: AuditRow, key: 'before' | 'after', lead = ''): string | undefined {
	const g = r.detail?.[key] as Partial<ServiceGrant> | null | undefined;
	if (!g || (g.level !== 'look' && g.level !== 'ask' && g.level !== 'use')) return undefined;
	const words = grantWords({
		level: g.level,
		repos: Array.isArray(g.repos) ? g.repos : null,
		ends_at: typeof g.ends_at === 'number' ? g.ends_at : null,
		ask_before_deleting: g.ask_before_deleting === true,
	});
	return `${lead}${words}${g.ask_before_deleting === true ? ', asks before deleting' : ''}`;
}

function accessChanged(r: AuditRow): Said {
	const was = grant(r, 'before', 'Was: ');
	const is = grant(r, 'after', 'Now: ');
	return {
		what: `Changed what ${r.target ?? 'someone'} can do on GitHub`,
		about: [is, was].filter(Boolean).join('. ') || undefined,
	};
}

function serviceAnswered(r: AuditRow): Said {
	const who = r.target ?? 'someone';
	const about = text(r, 'repo') ?? undefined;
	if (text(r, 'kind') === 'access') {
		return text(r, 'answer') === 'give'
			? { what: `Gave ${who} the access they asked for on GitHub`, about }
			: { what: `Didn’t give ${who} the access they asked for on GitHub`, about };
	}
	const action = text(r, 'action') ?? 'change something on GitHub';
	switch (text(r, 'answer')) {
		case 'once':
			return { what: `Let ${who} ${action}, once`, about };
		case 'always':
			return { what: `Let ${who} ${action}, from then on without asking`, about };
		default:
			return { what: `Didn’t let ${who} ${action}`, about };
	}
}

function filesDeleted(r: AuditRow): Said {
	const [n, bytes] = [num(r, 'files'), num(r, 'bytes')];
	return {
		what: `Had ${account(r)}’s files deleted for good`,
		about:
			n === null || bytes === null
				? undefined
				: `${n} ${n === 1 ? 'file' : 'files'}, ${formatBytes(bytes)}`,
	};
}

function agentsOff(r: AuditRow): string {
	const n = num(r, 'agents');
	const which =
		n === null ? 'the scheduled agents' : n === 1 ? 'a scheduled agent' : `${n} scheduled agents`;
	return `Switched off ${which} of ${account(r)}`;
}

function leavingAnswered(r: AuditRow): string {
	const item = text(r, 'item');
	const services: Record<string, string> = {
		github: 'GitHub',
		claude: 'Claude',
		openai: 'OpenAI',
		openrouter: 'OpenRouter',
	};
	const what = (item === 'service' ? services[r.target ?? ''] : r.target) ?? 'something';
	const after = `after ${r.subjectName ?? 'somebody'} left`;
	const key = item === 'everyone' || item === 'account';
	switch (text(r, 'answer')) {
		case 'done':
			return key
				? `Said that the key ${what} was ${item === 'everyone' ? 'replaced' : 'ended'} ${after}`
				: `Said that ${r.subjectName ?? 'somebody'} was removed from ${what}`;
		case 'not_needed':
			return key
				? `Chose to keep the key ${what} ${after}`
				: `Said that ${r.subjectName ?? 'somebody'} had no access to ${what}`;
		default:
			return `Opened ${key ? `the key ${what}` : what} again on the list for ${r.subjectName ?? 'somebody'}`;
	}
}

function spendingAnswered(r: AuditRow): string {
	const usd = num(r, 'extra_usd');
	if (text(r, 'answer') === 'stays') return `Kept ${spender(r)} stopped at the spending limit`;
	return `Let ${spender(r)} spend ${usd === null ? '' : `${amount(usd)} `}more for the month`;
}

/** Whose key it was. Those written down before there were others say nothing. */
function aiService(r: AuditRow): AiService {
	const id = text(r, 'provider') ?? 'anthropic';
	return AI_SERVICES[Object.hasOwn(AI_SERVICES, id) ? (id as AiProvider) : 'anthropic'];
}

/** "Claude, Kola Studio, which ends in 4Q7A". Its last four, never the key. */
function aiKey(r: AuditRow): string {
	const last4 = text(r, 'last4');
	const name = text(r, 'name') ?? r.target ?? aiService(r).aKey;
	return last4 ? `${name}, which ends in ${last4}` : name;
}

const WORDS: Readonly<Record<string, Say>> = {
	'pair.started': () => 'Started pairing a device',
	'pair.failed': pairingFailed,
	'pair.denied': (r) => `Didn’t let ${device(r)} pair`,
	'pair.allowed': (r) => {
		const can = may(r, 'tier');
		return `Paired ${device(r)}${can ? `. It may ${can}` : ''}`;
	},
	'pair.cancelled': (r) =>
		text(r, 'reason') === 'replaced'
			? 'Made a new pairing code, so the one before stopped working'
			: 'Cancelled a pairing',
	'device.tier_changed': (r) => {
		const [from, to] = [may(r, 'from'), may(r, 'to')];
		if (!to) return `Changed what ${device(r)} may do`;
		return `${r.target ?? r.subjectDeviceName ?? 'A device'} may now ${to}${from ? `. Before, it could ${from}` : ''}`;
	},
	'device.revoked': deviceRemoved,
	'device.expired': (r) => `Removed ${device(r)}, which hadn’t been used for a long time`,
	'routing.changed': (r) =>
		text(r, 'mode') === 'this_device'
			? `Only ${r.subjectDeviceName ?? 'one device'} may answer requests now`
			: 'Every device that may answer requests can do so again',

	'member.added': (r) => `${starts(r)} joined${asA(role(r, 'role'))}${oneFile(r)}`,
	'member.role_changed': roleChanged,
	'member.removed': (r) => `Removed ${person(r)} from the project`,
	'member.restored': (r) => `Gave ${person(r)} access again${asA(role(r, 'role'))}`,
	'member.expired': (r) => `${starts(r)}’s access ran out`,
	'person.access_ended': (r) => `Ended ${account(r)}’s access to this server`,
	'person.keys_removed': keysRemoved,
	'person.agents_off': agentsOff,
	'person.leaving_answered': leavingAnswered,
	'person.files_kept': (r) => {
		const until = num(r, 'until');
		return `Chose to keep ${account(r)}’s files ${until === null ? 'until somebody decides' : `until ${day(until, r.atMs)}`}`;
	},
	'person.files_deleted': filesDeleted,
	'person.access_restored': (r) =>
		`Brought ${account(r)} back to this server${r.detail?.new_password === true ? ', with a new password' : ''}`,
	'invite.issued': inviteMade,
	'invite.revoked': inviteEnded,
	'invite.accepted': (r) =>
		`${starts(r)} accepted an invite${r.detail?.new_account === true ? ' and made an account' : ''}`,
	'policy.changed': roleAllows,
	'policy.owner_approval_changed': (r) =>
		r.detail?.required === true
			? 'Sensitive requests now come only to the owner'
			: 'Sensitive requests, except those about secrets, no longer come only to the owner',
	'ownership.offered': (r) =>
		`Offered ${r.target ?? 'the project'} to ${r.subjectName ?? 'someone'}`,
	'ownership.accepted': (r) =>
		`Took over ${r.target ?? 'the project'}${text(r, 'from') ? ` from ${text(r, 'from')}` : ''}`,
	'ownership.declined': (r) => `Didn’t take over ${r.target ?? 'the project'}`,
	'link.created': (r) =>
		`Made a link to ${file(r)}${r.detail?.passcode === true ? ', with a passcode' : ''}`,
	'link.revoked': (r) =>
		`Turned off the link to ${file(r)}${text(r, 'by') === 'admin' ? ', as an administrator' : ''}`,

	'permission.decided': answered,
	'permission.refused': unanswered,

	'dispatch.sent': sent,

	'spending.limit_changed': limitChanged,
	'spending.answered': spendingAnswered,

	'ai_key.shared': (r) => ({ what: `Shared ${aiService(r).aKey}`, about: aiKey(r) }),
	'ai_key.replaced': (r) => ({
		what: `Replaced the shared ${aiService(r).key} key`,
		about: aiKey(r),
	}),
	'ai_key.changed': (r) => ({
		what: `Changed the shared ${aiService(r).key} key`,
		about: aiKey(r),
	}),
	'ai_key.stopped': (r) => ({ what: `Stopped sharing ${aiService(r).aKey}`, about: aiKey(r) }),
	'agent.stopped': (r) => `Stopped all of ${r.target ?? 'an agent'}’s access`,
	'agent.allowed': (r) => `Allowed ${r.target ?? 'an agent'} again`,
	'service.connected': (r) => ({ what: 'Connected GitHub', about: githubKey(r) }),
	'service.replaced': (r) => ({ what: 'Replaced the GitHub key', about: githubKey(r) }),
	'service.disconnected': (r) => ({ what: 'Disconnected GitHub', about: githubKey(r) }),
	'service.access_given': (r) => ({
		what: `Gave ${r.target ?? 'someone'} access to GitHub`,
		about: grant(r, 'after'),
	}),
	'service.access_changed': accessChanged,
	'service.access_ended': (r) => {
		const always = text(r, 'always');
		return always
			? {
					what: `${r.target ?? 'Someone'} has to ask again on GitHub`,
					about: [`To ${always}`, text(r, 'repo')].filter(Boolean).join(', in '),
				}
			: {
					what: `Ended ${r.target ?? 'someone'}’s access to GitHub`,
					about: grant(r, 'before', 'Was: '),
				};
	},
	'service.used': (r) => {
		const [who, action] = [text(r, 'agent') ?? 'A run', text(r, 'action')];
		return {
			what: action ? `${who} used GitHub to ${action}` : `${who} read from GitHub`,
			about: r.target ?? undefined,
		};
	},
	'service.refused': (r) => ({
		what: `Didn’t let ${text(r, 'agent') ?? 'a run'} ${text(r, 'action') ?? 'read from GitHub'}`,
		about: r.target ?? undefined,
	}),
	'service.asked': (r) => ({
		what:
			text(r, 'kind') === 'access'
				? 'Asked for access to GitHub'
				: `Asked before a change on GitHub: ${text(r, 'action') ?? 'something'}`,
		about: r.target ?? undefined,
	}),
	'service.answered': serviceAnswered,

	'auth.login_ok': () => 'Signed in',
	'auth.login_fail': wrongSignIn,
	'auth.login_throttled': (r) => `Too many tries to sign in as ${account(r)}, so it has to wait`,
	'auth.logout': () => 'Signed out',
	'auth.password_changed': (r) => `Changed the password of ${account(r)}`,
	'auth.account_created': (r) =>
		`Made the account ${account(r)}${r.detail?.is_admin === true ? ', an administrator' : ''}`,
	'auth.account_disabled': (r) => `Turned off the account ${account(r)}`,
	'auth.account_enabled': (r) => `Turned the account ${account(r)} back on`,
	'auth.sessions_revoked': (r) => `Signed ${account(r)} out everywhere`,
	'auth.provision_failed': (r) =>
		text(r, 'reason') === 'max_accounts'
			? `Couldn’t make the account ${account(r)}: this server has no room for another`
			: `Couldn’t make the account ${account(r)}`,
	'auth.probe_failed': (r) => ({
		what: 'The server failed a check when it started',
		about: text(r, 'check') ?? undefined,
	}),
	'share.artifact_viewed': (r) => ({
		what: 'Opened something in a shared project',
		about: r.target ?? undefined,
	}),
	'app.locked': (r) =>
		text(r, 'reason') === 'idle' ? 'Ikenga locked itself after time away' : 'Locked Ikenga',
	'app.unlocked': () => 'Unlocked Ikenga',
	'vault.locked': () => 'Locked the secrets',
	'vault.unlocked': () => 'Unlocked the secrets',
	'key.used': keyUsed,
	'key.saved': (r) => keyChanged(r, 'Saved'),
	'key.removed': (r) => keyChanged(r, 'Removed'),
	'key.list_changed': keyListChanged,
	'store.created': () => 'This log started',
	'audit.verified': (r) =>
		r.detail?.ok === false
			? `Checked this log and found damage${at(r, 'broken_at_seq')}`
			: 'Checked this log and found no damage',
	'audit.exported': (r) => {
		const n = num(r, 'rows');
		if (n === null) return 'Exported this log';
		return `Exported ${n} ${n === 1 ? 'entry' : 'entries'} of this log`;
	},
	'audit.chain_broken': (r) => `This log was found damaged${at(r, 'broken_at_seq')}`,
	'audit.resealed': () => 'Repaired this log. The damage stays marked in it',
	'secrets.kek_rotated': () => 'Replaced the key that protects saved secrets',
	'server.update_requested': (r) => {
		const to = text(r, 'to');
		return `Asked for a server update${to ? ` to ${to}` : ''}`;
	},
	'sender.vault_changed': senderKeys,
	'link.opened': (r) => `Opened a link to ${file(r)}`,
	'link.downloaded': (r) => `Downloaded ${file(r)} from a link`,
	'link.locked': (r) => {
		const until = num(r, 'until');
		return `Too many wrong passcodes locked the link to ${file(r)}${until ? ` until ${clock(until)}` : ''}`;
	},
	'changes.staged': (r) => ({ what: 'Ticked changes to commit', about: r.target ?? undefined }),
	'changes.unstaged': (r) => ({ what: 'Unticked changes', about: r.target ?? undefined }),
	'changes.reverted': (r) => ({ what: 'Reverted changes', about: r.target ?? undefined }),
	'changes.put_back': (r) => ({ what: 'Put changes back', about: r.target ?? undefined }),
};

export const hasWords = (kind: string): boolean => Object.hasOwn(WORDS, kind);

/** What an entry says. A kind this version doesn't know shows its own name. */
export function inWords(r: AuditRow): Said {
	const said = own(WORDS, r.kind)?.(r) ?? { what: r.kind, about: r.target ?? undefined };
	return typeof said === 'string' ? { what: said } : said;
}

/** Kinds nobody did: a time that ran out, or something Ikenga found. */
const BY_ITSELF: ReadonlySet<string> = new Set([
	'device.expired',
	'member.expired',
	'store.created',
	'audit.chain_broken',
	'auth.probe_failed',
]);
const BY_VISITOR: ReadonlySet<string> = new Set(['link.opened', 'link.downloaded', 'link.locked']);

/** Who did it, and whether that is a name or only a description. */
export function who(r: AuditRow): { name: string; known: boolean } {
	const not = (name: string) => ({ name, known: false });
	// Its `principalId` is the account it was done to.
	if (r.via === 'cli') return not('Server administrator');
	if (BY_VISITOR.has(r.kind)) return not('Someone with the link');
	if (r.kind === 'pair.failed')
		return not(text(r, 'reason') === 'expired' ? 'Ikenga' : 'Unknown device');
	// The account that was tried is not who tried it.
	if (r.kind === 'auth.login_fail' || r.kind === 'auth.login_throttled') return not('Unknown');
	if (BY_ITSELF.has(r.kind)) return not('Ikenga');
	if (r.kind === 'app.locked' && text(r, 'reason') === 'idle') return not('Ikenga');
	if (r.kind === 'permission.refused' && text(r, 'outcome') !== null) return not('Nobody');
	if (r.kind === 'device.revoked' && r.via === 'system') return not('Ikenga');
	if (r.actorName) return { name: r.actorName, known: true };
	if (r.principalId) return { name: `Account ${shortId(r.principalId)}`, known: true };
	return not('Ikenga');
}

/** "Firefox", "Chrome", "Safari" or "Edge". */
export function browserName(ua: string | null): string | null {
	if (!ua) return null;
	if (/Edg\//.test(ua)) return 'Edge';
	if (/Firefox\//.test(ua)) return 'Firefox';
	if (/Chrome\//.test(ua)) return 'Chrome';
	if (/Safari\//.test(ua)) return 'Safari';
	return null;
}

/** The device it came from, or what is known instead: a browser, an address. */
export function from(r: AuditRow): { name: string | null; address: string | null } {
	if (r.via === 'cli') return { name: 'The server’s terminal', address: null };
	if (r.deviceName) return { name: r.deviceName, address: null };
	if (r.deviceId) return { name: `Device ${shortId(r.deviceId)}`, address: null };
	const browser = browserName(r.userAgent) ?? (r.via === 'session' ? 'A browser' : null);
	return { name: browser, address: r.remoteAddr };
}
