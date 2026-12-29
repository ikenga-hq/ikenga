// The keys that can be shared and a person's own sign-ins, in words, and what a
// pasted key is before it goes anywhere. No calls to the host here.

import type {
	AiAccounts,
	AiKeyRefusal,
	AiProvider,
	SharedKey,
	SharedKeyUse,
} from '@/lib/tauri-cmd';

/** A service a key can be shared for, and the one program the key is for. */
export interface AiService {
	id: AiProvider;
	/** The engine that runs on it, as it is detected. */
	engine: string;
	/** Who has the key and sends the bill. */
	name: string;
	/** As in "the shared … key", with its article. */
	key: string;
	aKey: string;
	/** What a person sees at work, and what they install. */
	program: string;
	installed: string;
	/** What someone signs in to with their own. */
	plan: string;
	/** Where its keys are made, and the same with its preposition. */
	from: string;
	at: string;
	keysUrl: string;
	openKeys: string;
}

export const AI_SERVICES: Readonly<Record<AiProvider, AiService>> = {
	anthropic: {
		id: 'anthropic',
		engine: 'claude-code',
		name: 'Anthropic',
		key: 'Claude',
		aKey: 'a Claude key',
		program: 'Claude',
		installed: 'Claude Code',
		plan: 'Your own Claude plan',
		from: 'the Claude Console',
		at: 'in the Claude Console',
		keysUrl: 'https://platform.claude.com/settings/keys',
		openKeys: 'Open the Claude Console',
	},
	openai: {
		id: 'openai',
		engine: 'codex',
		name: 'OpenAI',
		key: 'OpenAI',
		aKey: 'an OpenAI key',
		program: 'Codex',
		installed: 'Codex',
		plan: 'Your own ChatGPT plan or OpenAI key',
		from: 'the OpenAI Platform',
		at: 'on the OpenAI Platform',
		keysUrl: 'https://platform.openai.com/api-keys',
		openKeys: 'Open the OpenAI Platform',
	},
	openrouter: {
		id: 'openrouter',
		engine: 'opencode',
		name: 'OpenRouter',
		key: 'OpenRouter',
		aKey: 'an OpenRouter key',
		program: 'OpenCode',
		installed: 'OpenCode',
		plan: 'The services you signed in to yourself',
		from: 'OpenRouter',
		at: 'at OpenRouter',
		keysUrl: 'https://openrouter.ai/keys',
		openKeys: 'Open OpenRouter',
	},
};
export const AI_PROVIDERS = Object.keys(AI_SERVICES) as AiProvider[];

/** Whose key an engine can run on, or `null`. */
export const serviceOf = (engine: string): AiService | null =>
	Object.values(AI_SERVICES).find((s) => s.engine === engine) ?? null;

/** The key this person can use for it, or `null`. An older server answers
 *  without the services: then there is nothing to offer. */
export function usableKey(
	accounts: AiAccounts | undefined,
	provider: AiProvider
): SharedKey | null {
	const of = accounts?.available ? accounts.providers?.[provider] : undefined;
	return of?.me.may_use_shared ? of.shared : null;
}

export const NEEDS_A_LIMIT = 'Set at least one limit before you share it with everyone.';

export type Pasted =
	| { key: string }
	/** Not sent anywhere: this alone says what is wrong with it. */
	| { wrong: Extract<AiKeyRefusal, 'subscription_token' | 'admin_key' | 'not_a_key'> };

/** Looked for anywhere in the text: people paste the whole line, or the whole
 *  file, that a sign-in was kept in. */
const NOT_TO_SHARE: Record<AiProvider, { plan?: RegExp; admin?: RegExp; key: RegExp }> = {
	anthropic: {
		plan: /sk-ant-o(?:at|rt)/i,
		admin: /sk-ant-admin/i,
		key: /^sk-ant-[\w-]{16,}$/,
	},
	openai: {
		// What Codex keeps after a sign-in with ChatGPT.
		plan: /(?:^|[^\w-])(?:eyJ[\w-]{8,}|rt[._][\w.-]{8,})/,
		admin: /sk-admin-/i,
		key: /^sk-(?!ant-|or-)[\w-]{29,}$/,
	},
	openrouter: { key: /^sk-or-v1-[\w-]{23,}$/ },
};

/** What was pasted. A terminal breaks a long line, so spaces and line ends are
 *  taken out first. */
export function readPasted(provider: AiProvider, text: string): Pasted {
	const all = text.replace(/\s+/g, '');
	const is = NOT_TO_SHARE[provider];
	if (is.plan?.test(all)) return { wrong: 'subscription_token' };
	if (is.admin?.test(all)) return { wrong: 'admin_key' };
	const key = all.replace(/^["'`]+|["'`]+$/g, '');
	return is.key.test(key) ? { key } : { wrong: 'not_a_key' };
}

type Said = Exclude<AiKeyRefusal, 'subscription_token'>;
const REFUSED: Record<AiProvider, Record<Exclude<Said, 'unreachable'>, string>> = {
	anthropic: {
		admin_key:
			'This is an admin key. It manages the whole Claude Console and can’t run Claude. Make an ordinary key there, and paste that.',
		not_a_key:
			'This doesn’t look like a key from the Claude Console. Copy the whole key and paste it again. They start with sk-ant-api.',
		refused:
			'Anthropic turned this key down. It may have been deleted or turned off. Check it in the Claude Console, or make a new one.',
	},
	openai: {
		admin_key:
			'This is an admin key. It manages the whole OpenAI organization and can’t run Codex. Make a key in one of its projects, and paste that.',
		not_a_key:
			'This doesn’t look like a key from OpenAI. Copy the whole key and paste it again. They start with sk-proj- or sk-svcacct-.',
		refused:
			'OpenAI turned this key down. It may have been deleted, or limited to other uses. Check it on the OpenAI Platform, or make a new one.',
	},
	openrouter: {
		admin_key:
			'This key manages other keys and can’t run OpenCode. Make an ordinary key at OpenRouter, and paste that.',
		not_a_key:
			'This doesn’t look like a key from OpenRouter. Copy the whole key and paste it again. They start with sk-or-v1-.',
		refused:
			'OpenRouter turned this key down. It may have been deleted, turned off or used up. Check it at OpenRouter, or make a new one.',
	},
};
/** Why a key can't be shared, and what to do. A token from somebody's own plan
 *  has more to say, and says it itself. */
export const keyRefused = (provider: AiProvider, reason: Said): string =>
	reason === 'unreachable'
		? `Couldn’t reach ${AI_SERVICES[provider].name} to test it, so nothing was saved. Check the server’s connection, then paste it again.`
		: REFUSED[provider][reason];

/** A refusal, as a sentence. Nothing that looks like a key is ever repeated. */
export function refusal(e: unknown): { code: string | null; message: string } {
	const text = (e instanceof Error ? e.message : String(e)).replace(
		/(?:sk-ant-|sk-(?=[\w-]{16})|github_pat_|gh[a-z]_)[\w-]+/g,
		'the key'
	);
	const m = /^(?:\w+: )?([a-z][a-z_]*): ([\s\S]+)$/.exec(text);
	const said = (m ? m[2] : text).trim();
	return {
		code: m ? m[1] : null,
		message: said.charAt(0).toUpperCase() + said.slice(1) + (/[.!?]$/.test(said) ? '' : '.'),
	};
}

const known = (code: string | null): code is Said =>
	code === 'unreachable' || (code !== null && Object.hasOwn(REFUSED.anthropic, code));

/** Why a change to a shared key was refused. */
export function whyRefused(provider: AiProvider, e: unknown): string {
	const { code, message } = refusal(e);
	if (code === 'limit_needed') return NEEDS_A_LIMIT;
	return known(code) ? keyRefused(provider, code) : message;
}

/** Agents aren't counted: the server only knows those that have run. */
export const everyoneNow = (people: number): string =>
	`${people.toLocaleString()} ${people === 1 ? 'person' : 'people'} and their agents, and anyone who joins later`;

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
export function keyTrouble(
	{ name }: AiService,
	state: SharedKey['state'],
	owner: boolean
): string | null {
	switch (state) {
		case 'refused':
			return `${name} turned this key down, so nothing can run on it. ${
				owner ? 'Replace it with a new one.' : 'The owner has to replace it.'
			}`;
		case 'unreachable':
			return `The server couldn’t reach ${name} when it last tried this key.`;
		default:
			return null;
	}
}
