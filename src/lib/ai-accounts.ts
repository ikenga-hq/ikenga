// The shared Claude key and a person's own sign-in, in words, and what a pasted
// key is before it goes anywhere. No calls to the host here.

import type { AiAccounts, AiKeyRefusal, SharedKey, SharedKeyUse } from '@/lib/tauri-cmd';

export const CONSOLE_KEYS_URL = 'https://platform.claude.com/settings/keys';

export const NEEDS_A_LIMIT = 'Set at least one limit before you share it with everyone.';

export type Pasted =
	| { key: string }
	/** Not sent anywhere: this alone says what is wrong with it. */
	| { wrong: Extract<AiKeyRefusal, 'subscription_token' | 'admin_key' | 'not_a_key'> };

/** What was pasted. A terminal breaks a long line, so spaces and line ends are
 *  taken out first. */
export function readPasted(text: string): Pasted {
	const all = text.replace(/\s+/g, '');
	// Anywhere in it: people paste the whole line that Claude Code printed.
	if (/sk-ant-o(?:at|rt)/i.test(all)) return { wrong: 'subscription_token' };
	if (/sk-ant-admin/i.test(all)) return { wrong: 'admin_key' };
	const key = all.replace(/^["'`]+|["'`]+$/g, '');
	return /^sk-ant-[\w-]{16,}$/.test(key) ? { key } : { wrong: 'not_a_key' };
}

/** Why a key can't be shared, and what to do. The subscription token has more
 *  to say, and says it itself. */
export const KEY_REFUSED: Record<Exclude<AiKeyRefusal, 'subscription_token'>, string> = {
	admin_key:
		'This is an admin key. It manages the whole Claude Console and can’t run Claude. Make an ordinary key there, and paste that.',
	not_a_key:
		'This doesn’t look like a key from the Claude Console. Copy the whole key and paste it again. They start with sk-ant-api.',
	refused:
		'Anthropic turned this key down. It may have been deleted or turned off. Check it in the Claude Console, or make a new one.',
	unreachable:
		'Couldn’t reach Anthropic to test it, so nothing was saved. Check the server’s connection, then paste it again.',
};

/** A refusal, as a sentence. Nothing that looks like a key is ever repeated. */
export function refusal(e: unknown): { code: string | null; message: string } {
	const text = (e instanceof Error ? e.message : String(e)).replace(/sk-ant-[\w-]+/g, 'the key');
	const m = /^(?:\w+: )?([a-z][a-z_]*): ([\s\S]+)$/.exec(text);
	const said = (m ? m[2] : text).trim();
	return {
		code: m ? m[1] : null,
		message: said.charAt(0).toUpperCase() + said.slice(1) + (/[.!?]$/.test(said) ? '' : '.'),
	};
}

const known = (code: string | null): code is Exclude<AiKeyRefusal, 'subscription_token'> =>
	code !== null && Object.hasOwn(KEY_REFUSED, code);

/** Why a change to the shared key was refused. */
export function whyRefused(e: unknown): string {
	const { code, message } = refusal(e);
	if (code === 'limit_needed') return NEEDS_A_LIMIT;
	return known(code) ? KEY_REFUSED[code] : message;
}

const count = (n: number, one: string, many: string) =>
	`${n.toLocaleString()} ${n === 1 ? one : many}`;

/** "3 people and their 4 agents". */
export function howMany(people: number, agents: number): string {
	const who = count(people, 'person', 'people');
	if (agents === 0) return who;
	return `${who} and ${people === 1 ? '' : 'their '}${count(agents, 'agent', 'agents')}`;
}

/** Who may use the key. Only the owner has the names; anyone else reads less. */
export function whoUses(use: SharedKeyUse, data: Pick<AiAccounts, 'people' | 'agents'>): string {
	if (use.kind === 'everyone') return 'Everyone and their agents, also people who join later';
	const names = [
		...use.people.map((id) => data.people.find((p) => p.id === id)?.name),
		...use.agents.map((id) => {
			const agent = data.agents.find((a) => a.id === id);
			const person = data.people.find((p) => p.id === agent?.person_id);
			return agent && (person ? `${agent.name} (${person.name})` : agent.name);
		}),
	].filter((n): n is string => Boolean(n));
	const missing = use.people.length + use.agents.length - names.length;
	if (names.length === 0) return 'Only people and agents the owner chose';
	const listed = [
		...names,
		...(missing > 0 ? [`${missing} who ${missing === 1 ? 'isn’t' : 'aren’t'} here any more`] : []),
	];
	return listed.length === 1
		? `Only ${listed[0]}`
		: `Only ${listed.slice(0, -1).join(', ')} and ${listed[listed.length - 1]}`;
}

/** What is wrong with the shared key now, or `null`. */
export function keyTrouble(state: SharedKey['state'], owner: boolean): string | null {
	switch (state) {
		case 'refused':
			return owner
				? 'Anthropic turned this key down, so nothing can run on it. Replace it with a new one.'
				: 'Anthropic turned this key down, so nothing can run on it. The owner has to replace it.';
		case 'unreachable':
			return 'The server couldn’t reach Anthropic when it last tried this key.';
		default:
			return null;
	}
}
