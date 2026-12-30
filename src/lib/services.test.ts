// The words about giving access to GitHub, and what is taken as a key or a
// project.

import { describe, expect, it } from 'vitest';

import {
	askTitle,
	cameOfIt,
	endOf,
	grantWords,
	isMore,
	keyTrouble,
	placeName,
	readGithubKey,
	readRepo,
	serviceAskOf,
} from './services';
import type { ServiceAsk, ServiceGrant } from './tauri-cmd';

const ask = (over: Partial<ServiceAsk> = {}): ServiceAsk => ({
	id: 'a1',
	kind: 'use',
	person_id: 'tobi',
	person_name: 'Tobi',
	agent_id: 'tobi/scout',
	agent_name: '@scout',
	repo: 'kola-studio/kola-web',
	level: null,
	reason: '',
	words: 'merge pull request #212',
	deletes: false,
	asked_at: 0,
	ends_at: 0,
	state: 'waiting',
	answered_by: null,
	answered_at: null,
	status: null,
	person_level: 'use',
	can_answer: true,
	can_always: true,
	always_words: 'merge pull requests',
	...over,
});

it('takes a project as owner/name or as its address, and nothing else', () => {
	for (const t of [
		'Kola-Studio/Kola-Web',
		' https://github.com/kola-studio/kola-web/ ',
		'github.com/kola-studio/kola-web.git',
	]) {
		expect(readRepo(t), t).toBe('kola-studio/kola-web');
	}
	for (const t of [
		'',
		'kola-web',
		'kola-studio/',
		'kola-studio/..',
		'-kola/web',
		'https://example.com/kola-studio/kola-web',
		'https://github.com/kola-studio/kola-web/pulls',
		'kola studio/web',
	]) {
		expect(readRepo(t), t).toBeNull();
	}
});

it('takes only a personal access token, with what a paste brings along', () => {
	const key = 'github_pat_made_up_for_a_test_0000Qx7A';
	expect(readGithubKey(` "${key.slice(0, 20)}\n${key.slice(20)}" `)).toEqual({ key });
	expect(readGithubKey('ghp_madeupforatest000000000000')).toHaveProperty('key');
	// A sign-in of the gh command, an app's, somebody's password.
	for (const t of ['gho_madeupforatest000000000000', 'ghs_madeupforatest0000000', 'hunter2']) {
		expect(readGithubKey(t)).toEqual({ wrong: 'not_a_key' });
	}
});

it('ends a day or a week at its last moment, a Sunday at that Sunday', () => {
	const tuesday = new Date(2026, 11, 29, 9);
	expect(new Date(endOf('day', tuesday))).toEqual(new Date(2026, 11, 29, 23, 59, 59, 999));
	expect(new Date(endOf('week', tuesday))).toEqual(new Date(2027, 0, 3, 23, 59, 59, 999));
	const sunday = new Date(2027, 0, 3, 22);
	expect(endOf('week', sunday)).toBe(endOf('day', sunday));
});

it('says what is allowed, where and until when', () => {
	const g: ServiceGrant = {
		level: 'ask',
		repos: ['kola-studio/kola-web'],
		ends_at: null,
		ask_before_deleting: false,
	};
	expect(grantWords(g)).toBe('Use, ask first, in kola-studio/kola-web');
	expect(grantWords({ ...g, level: 'look', repos: null })).toBe('Look, in every project');
	expect(grantWords({ ...g, repos: ['a/1', 'a/2', 'a/3', 'a/4'] })).toContain('and 1 more');
	expect(grantWords({ ...g, ends_at: Date.now() })).toMatch(/, until .*\d/);
	expect([placeName(null), placeName(['a/1']), placeName(['a/1', 'a/2'])]).toEqual([
		'Every project',
		'a/1',
		'2 projects',
	]);
	expect([isMore('use', 'ask'), isMore('ask', 'ask'), isMore('look', 'use')]).toEqual([
		true,
		false,
		false,
	]);
});

describe('a request', () => {
	it('names the agent, or whose run without a name it is', () => {
		expect(askTitle(ask())).toBe('@scout wants to merge pull request #212');
		expect(askTitle(ask({ state: 'denied' }))).toBe('@scout wanted to merge pull request #212');
		expect(askTitle(ask({ agent_id: null, agent_name: null }))).toBe(
			'A run of Tobi’s without a name wants to merge pull request #212'
		);
		expect(askTitle(ask({ kind: 'access', agent_id: null, agent_name: null }))).toBe(
			'Tobi asks for access to GitHub'
		);
	});

	it('says what came of it, and never that it was done when nobody knows', () => {
		const said = (over: Partial<ServiceAsk>, answer_text: string | null = null) =>
			cameOfIt({ ...ask(over), answer_text });
		expect(said({ state: 'done', status: 200 })).toBe('Allowed, and GitHub did it');
		expect(said({ state: 'done', status: 409 }, 'Head branch was modified')).toBe(
			'Allowed, but GitHub turned it down: Head branch was modified'
		);
		expect(said({ state: 'unknown' })).toMatch(/isn’t clear whether GitHub did it/);
		expect(said({ state: 'denied' })).toBe('Denied. Nothing was sent');
		expect(said({ state: 'over' })).toMatch(/^Nobody answered/);
		expect(said({ state: 'done', kind: 'access' })).toBe('Given');
		expect(said({ state: 'denied', kind: 'access' })).toBe('Not given');
	});

	it('is known by its notice, and nothing else is', () => {
		const of = (action: unknown) => serviceAskOf({ action: action as never });
		expect(of({ kind: 'service.decide', requestId: 'a1' })).toEqual({ requestId: 'a1' });
		for (const a of [
			null,
			{ kind: 'service.decide' },
			{ kind: 'service.decide', requestId: '' },
			{ kind: 'permission.decide', requestId: 'a1' },
		]) {
			expect(of(a)).toBeNull();
		}
	});
});

it('tells the owner to replace a refused key, and anyone else who has to', () => {
	expect(keyTrouble('refused', true)).toContain('Replace it with a new one');
	expect(keyTrouble('refused', false)).toContain('The owner has to replace it');
	expect(keyTrouble('working', true)).toBeNull();
});
