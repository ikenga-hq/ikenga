import { describe, expect, it } from 'vitest';

import type { PersonAccess, ServerAccess } from '@/lib/access/client';
import {
	lastGiven,
	type ServerRow,
	serverCan,
	serverView,
	sources,
	waitingForRestart,
} from './access-server-model';

const NOW = 1_780_000_000_000;
const person = (id: string, over: Partial<PersonAccess> = {}): PersonAccess => ({
	id,
	name: id,
	me: false,
	disabled: false,
	agents: [],
	agentsSeenAt: null,
	restartNeeded: false,
	packages: null,
	...over,
});
const facts = (over: Partial<ServerAccess> = {}): ServerAccess => ({
	server: true,
	view: 'all',
	keys: [],
	ownKeys: [],
	people: [],
	unreadable: [],
	...over,
});
const table = (f: ServerAccess) => {
	const view = serverView(f, NOW);
	return Object.fromEntries(
		view.rows.map((r: ServerRow) => [
			r.name,
			Object.fromEntries(view.services.map((s) => [s.name, serverCan(f, r, s)])),
		])
	);
};

describe('who can use what on a server', () => {
	it('a key set for everyone reaches people, and no agent', () => {
		const f = facts({
			keys: [{ name: 'OPENAI_API_KEY', reach: 'everyone', personId: null }],
			people: [person('maya', { agents: [{ name: 'writer', projects: 1 }], agentsSeenAt: NOW })],
		});
		expect(table(f)).toEqual({ maya: { OpenAI: 'can' }, '@writer': { OpenAI: 'none' } });
	});

	it('a key set for one account reaches that person and their agents only', () => {
		const agents = [{ name: 'writer', projects: 1 }];
		const f = facts({
			keys: [{ name: 'GITHUB_TOKEN', reach: 'account', personId: 'maya' }],
			people: [
				person('maya', { agents, agentsSeenAt: NOW }),
				person('tunde', { agents: [{ name: 'lead', projects: 1 }], agentsSeenAt: NOW }),
			],
		});
		expect(table(f)).toEqual({
			maya: { GitHub: 'can' },
			'@writer': { GitHub: 'can' },
			tunde: { GitHub: 'none' },
			'@lead': { GitHub: 'none' },
		});
	});

	it('what couldn’t be read is never called no key', () => {
		const f = facts({
			keys: [{ name: 'GITHUB_TOKEN', reach: 'account', personId: 'maya' }],
			people: [person('maya'), person('tunde')],
			unreadable: [{ reach: 'account', personId: 'tunde' }],
		});
		expect(table(f).tunde.GitHub).toBe('unsure');
		expect(table(f).maya.GitHub).toBe('can');
	});

	it('someone who is turned off can use nothing', () => {
		const f = facts({
			keys: [{ name: 'OPENAI_API_KEY', reach: 'everyone', personId: null }],
			people: [person('maya'), person('tunde', { disabled: true })],
		});
		expect(table(f).tunde.OpenAI).toBe('none');
	});

	it('one’s own key is one’s own: not the agents’, and nobody else’s', () => {
		const f = facts({
			ownKeys: [{ name: 'RESEND_API_KEY', scope: 'workspace', scopeId: null }],
			people: [
				person('ned', { me: true, agents: [{ name: 'lead', projects: 1 }], agentsSeenAt: NOW }),
				person('maya'),
			],
		});
		expect(table(f)).toEqual({
			You: { Resend: 'can' },
			'@lead': { Resend: 'none' },
			maya: { Resend: 'none' },
		});
	});

	it('says where each key is set, once per name', () => {
		const people = [person('ned', { me: true }), person('maya'), person('tunde')];
		const f = facts({
			keys: [
				{ name: 'GITHUB_TOKEN', reach: 'everyone', personId: null },
				{ name: 'GITHUB_TOKEN', reach: 'account', personId: 'maya' },
				{ name: 'GITHUB_TOKEN', reach: 'account', personId: 'tunde' },
			],
			people,
		});
		const [github] = serverView(f, NOW).services;
		expect(sources(github, people)).toEqual([
			{ name: 'GITHUB_TOKEN', from: ['Set for everyone', 'Set for maya and tunde'] },
		]);
	});

	it('takes the last time a key went to that person, not to somebody else', () => {
		const at = (personId: string, atMs: number) => ({
			key: 'K',
			scope: 'account' as const,
			scopeId: null,
			package: null,
			personId,
			atMs,
		});
		const last = [at('maya', 5), at('tunde', 9), at('maya', 7)];
		expect(lastGiven(last, 'K', 'maya')).toBe(7);
		expect(lastGiven(last, 'K', 'ned')).toBeNull();
	});

	it('names only those who are known to wait for a restart', () => {
		const people = [
			person('maya', { restartNeeded: true }),
			person('tunde', { restartNeeded: null }),
			person('ada', { restartNeeded: true, disabled: true }),
		];
		expect(waitingForRestart(facts({ people })).map((p) => p.id)).toEqual(['maya']);
	});
});
