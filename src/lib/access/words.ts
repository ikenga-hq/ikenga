// What a device's level, a role and a permission are called on screen, and
// what each really allows. The rules are Rust's (`access::caps`,
// `access::rpc_requirements`); this only says them in plain words.
//
// A paired device works in your own workspace. A person works in one project
// you shared, where terminals, runs and conversations stay yours. So the same
// permission can mean less for a person than for a device.

import { CAPS, type Cap, type Role, TIERS, type Tier } from './caps.gen';

/** What a paired device may do. */
export const TIER_WORDS: Readonly<Record<Tier, { label: string; sub: string; may: string }>> = {
	view: {
		label: 'Watch',
		sub: 'See sessions and files, and comment',
		may: 'watch',
	},
	dispatch: {
		label: 'Watch and instruct',
		sub: 'Also tell agents what to do, and change files',
		may: 'watch and instruct',
	},
	approve: {
		label: 'Watch, instruct and answer',
		sub: 'Also allow or deny requests',
		may: 'watch, instruct and answer',
	},
	full: {
		label: 'Full control',
		sub: 'Everything this computer can do, including secrets and settings',
		may: 'do everything this computer can',
	},
};

export const TIER_CHOICES = TIERS.map((id) => ({ id, ...TIER_WORDS[id] }));

export const ROLE_NAMES: Readonly<Record<Role, string>> = {
	owner: 'Owner',
	operator: 'Operator',
	reviewer: 'Reviewer',
	guest: 'Guest',
};

/** One permission, as a role in a shared project has it. */
export const CAP_WORDS: Readonly<Record<Cap, { label: string; sub: string }>> = {
	files: { label: 'Read files', sub: 'And comment on them. A Guest opens only their file' },
	sessions: { label: 'Watch sessions', sub: 'See what agents are doing and have done' },
	dispatch: {
		label: 'Change files',
		sub: 'Only the owner can start agents or tell them what to do',
	},
	approve: { label: 'Answer requests', sub: 'Allow or deny what agents ask, in the whole project' },
	install: {
		label: 'Manage Ngwa',
		sub: 'Turn it on or off here, or remove it. Installing stays with the owner',
	},
	settings: { label: 'Change project settings', sub: 'Its settings, actions and keys' },
	secrets: { label: 'Read secrets', sub: 'Can’t be turned on for anyone else' },
};

const CAN: Readonly<Record<Cap, string>> = {
	files: 'read files',
	sessions: 'watch sessions',
	dispatch: 'change files',
	approve: 'answer requests',
	install: 'manage Ngwa',
	settings: 'change project settings',
	secrets: 'read secrets',
};

export function joinWords(words: readonly string[], last = 'and'): string {
	if (words.length <= 1) return words[0] ?? '';
	return `${words.slice(0, -1).join(', ')} ${last} ${words[words.length - 1]}`;
}

/** What someone with these permissions can and can't do in the whole project.
 *  Changing files needs reading them too, as the server checks both. */
export function projectAccess(caps: readonly Cap[]): { can: string; cannot: string } {
	const has = (c: Cap) =>
		c !== 'secrets' && caps.includes(c) && (c !== 'dispatch' || caps.includes('files'));
	const listed = CAPS.filter((c) => c !== 'secrets');
	return {
		can: joinWords(listed.filter(has).map((c) => CAN[c])),
		cannot: joinWords(['start agents', ...listed.filter((c) => !has(c)).map((c) => CAN[c])], 'or'),
	};
}
