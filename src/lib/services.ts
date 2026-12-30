// Giving access to a service (GitHub first), in words: the levels, what a
// request asks for, and what came of it. No calls to the host here.

import type {
	NotificationRow,
	ServiceAsk,
	ServiceGrant,
	ServiceKeyRefusal,
	ServiceLevel,
	ServiceRequest,
	Services,
} from '@/lib/tauri-cmd';

export const GITHUB_TOKENS_URL = 'https://github.com/settings/personal-access-tokens';
/** The page about GitHub, inside Access. */
export const GITHUB_ROUTE = '/settings/access?service=github';

export const LEVELS: ReadonlyArray<{ id: ServiceLevel; label: string; sub: string }> = [
	{ id: 'look', label: 'Look', sub: 'Read code, issues and pull requests' },
	{
		id: 'ask',
		label: 'Use, ask first',
		sub: 'Someone answers before it merges, deletes or changes something important',
	},
	{ id: 'use', label: 'Use', sub: 'No questions' },
];
const RANK: Record<ServiceLevel, number> = { look: 0, ask: 1, use: 2 };

export const levelName = (level: ServiceLevel): string => LEVELS[RANK[level]].label;
export const isMore = (a: ServiceLevel, than: ServiceLevel): boolean => RANK[a] > RANK[than];

/** "kola-studio/kola-web", "3 projects" or "Every project". */
export function placeName(repos: readonly string[] | null): string {
	if (repos === null) return 'Every project';
	return repos.length === 1 ? repos[0] : `${repos.length} projects`;
}

export const day = (at: number): string =>
	new Date(at).toLocaleDateString(undefined, {
		day: 'numeric',
		month: 'short',
		...(new Date(at).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
	});

/** The last moment of a day, or of the week it is in (Monday to Sunday). */
export function endOf(what: 'day' | 'week', from: Date): number {
	const d = new Date(from);
	if (what === 'week') d.setDate(d.getDate() + ((7 - d.getDay()) % 7));
	d.setHours(23, 59, 59, 999);
	return d.getTime();
}

/** "Use, ask first, in kola-studio/kola-web, until Jan 9" */
export function grantWords(g: ServiceGrant): string {
	return [
		levelName(g.level),
		g.repos === null
			? 'in every project'
			: `in ${g.repos.slice(0, 3).join(', ')}${g.repos.length > 3 ? ` and ${g.repos.length - 3} more` : ''}`,
		...(g.ends_at === null ? [] : [`until ${day(g.ends_at)}`]),
	].join(', ');
}

/** What was typed as a project, as `owner/name`, or `null`. A web address of
 *  one is taken too. */
export function readRepo(text: string): string | null {
	const t = text
		.trim()
		.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '')
		.replace(/(?:\.git)?\/?$/, '');
	return /^[a-z\d](?:[a-z\d-]{0,38})\/[\w.-]{1,100}$/i.test(t) && !/\/\.{1,2}$/.test(t)
		? t.toLowerCase()
		: null;
}
export const NOT_A_REPO = 'Write it as owner/name, such as kola-studio/kola-web.';

// ─── the key ─────────────────────────────────────────────────────────────────

/** A key as pasted, or what is wrong with it: then it isn't sent anywhere. */
export function readGithubKey(text: string): { key: string } | { wrong: ServiceKeyRefusal } {
	const key = text.replace(/\s+/g, '').replace(/^["'`]+|["'`]+$/g, '');
	return /^(?:github_pat_|ghp_)\w{20,}$/.test(key) ? { key } : { wrong: 'not_a_key' };
}

export const KEY_REFUSED: Record<ServiceKeyRefusal, string> = {
	not_a_key:
		'This doesn’t look like a personal access token from GitHub. Those start with github_pat_ or ghp_. Copy the whole token and paste it again.',
	refused:
		'GitHub turned this token down. It may have ended or been deleted there. Make a new one.',
	unreachable:
		'Couldn’t reach GitHub to test it, so nothing was saved. Check the server’s connection, then try again.',
};

/** What is wrong with the key now, or `null`. */
export function keyTrouble(state: NonNullable<Services['key']>['state'], owner: boolean) {
	switch (state) {
		case 'refused':
			return `GitHub turned the key down, so nobody can use it through Ikenga. ${owner ? 'Replace it with a new one.' : 'The owner has to replace it.'}`;
		case 'unreachable':
			return 'The server couldn’t reach GitHub when it last tried.';
		default:
			return null;
	}
}

// ─── requests ────────────────────────────────────────────────────────────────

/** The request behind a "Needs you" row about a service. */
export function serviceAskOf(row: Pick<NotificationRow, 'action'>): { requestId: string } | null {
	const a = row.action as { kind?: unknown; requestId?: unknown } | null;
	return a?.kind === 'service.decide' && typeof a.requestId === 'string' && a.requestId
		? { requestId: a.requestId }
		: null;
}

/** Who asks, as `reader` knows them. */
export function askerName(ask: ServiceAsk): string {
	if (ask.agent_id) return ask.agent_name || 'An agent';
	return ask.kind === 'access' ? ask.person_name : `A run of ${ask.person_name}’s without a name`;
}

/** "@scout wants to merge pull request #212" */
export function askTitle(ask: ServiceAsk): string {
	const who = askerName(ask);
	const now = ask.state === 'waiting';
	return ask.kind === 'use'
		? `${who} ${now ? 'wants' : 'wanted'} to ${ask.words}`
		: `${who} ${now ? 'asks' : 'asked'} for access to GitHub`;
}

/** What became of a request that waits no more. */
export function cameOfIt(ask: ServiceAsk & Partial<Pick<ServiceRequest, 'answer_text'>>): string {
	switch (ask.state) {
		case 'waiting':
			return 'Waiting for an answer';
		case 'denied':
			return ask.kind === 'use' ? 'Denied. Nothing was sent' : 'Not given';
		case 'over':
			return 'Nobody answered in time. Nothing was sent';
		case 'sending':
			return 'Allowed. It’s being sent to GitHub';
		case 'unknown':
			return 'Allowed, but it isn’t clear whether GitHub did it. Look there before anyone tries again';
		case 'done':
			if (ask.kind === 'access') return 'Given';
			if (ask.status === null || ask.status < 400) return 'Allowed, and GitHub did it';
			return `Allowed, but GitHub turned it down${ask.answer_text ? `: ${ask.answer_text}` : ''}`;
	}
}
