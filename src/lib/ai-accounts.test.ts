import { describe, expect, it } from 'vitest';

import {
	AI_PROVIDERS,
	AI_SERVICES,
	everyoneNow,
	readPasted,
	refusal,
	serviceOf,
	usableKey,
	whoUses,
	whyRefused,
} from './ai-accounts';

// Made up, like every key in these tests.
const KEY = 'sk-ant-api03-made-up-for-a-test-0000000000-4Q7A';

describe('what was pasted', () => {
	it('is a Console key, also when it was wrapped or quoted', () => {
		expect(readPasted('anthropic', KEY)).toEqual({ key: KEY });
		expect(readPasted('anthropic', `  "${KEY.slice(0, 20)}\n${KEY.slice(20)}"\n`)).toEqual({
			key: KEY,
		});
	});

	it('is a token from a subscription, wherever it stands in the text', () => {
		const wrong = { wrong: 'subscription_token' };
		expect(readPasted('anthropic', 'sk-ant-oat01-made-up-0000000000000000')).toEqual(wrong);
		expect(readPasted('anthropic', 'sk-ant-ort01-made-up-0000000000000000')).toEqual(wrong);
		expect(
			readPasted('anthropic', 'export CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-made-\nup-000')
		).toEqual(wrong);
		expect(readPasted('anthropic', '{"accessToken":"sk-ant-oat01-made-up-0000000"}')).toEqual(
			wrong
		);
	});

	it('is an admin key, or no key at all', () => {
		expect(readPasted('anthropic', 'sk-ant-admin01-made-up-000000000000')).toEqual({
			wrong: 'admin_key',
		});
		expect(readPasted('anthropic', 'sk-proj-made-up-0000000000000000')).toEqual({
			wrong: 'not_a_key',
		});
		expect(readPasted('anthropic', 'my password')).toEqual({ wrong: 'not_a_key' });
		expect(readPasted('anthropic', 'sk-ant-api03')).toEqual({ wrong: 'not_a_key' });
	});
});

describe('what was pasted for another service', () => {
	const PROJECT = 'sk-proj-made-up-for-a-test-00000000000000000000-7TXD';
	const ROUTER = 'sk-or-v1-made-up-for-a-test-000000000000-9KLM';
	it('is that service’s key, and never another one’s', () => {
		expect(readPasted('openai', ` '${PROJECT}'\n`)).toEqual({ key: PROJECT });
		expect(readPasted('openrouter', ROUTER)).toEqual({ key: ROUTER });
		for (const [provider, key] of [
			['openai', KEY],
			['openai', ROUTER],
			['openrouter', PROJECT],
			['openrouter', KEY],
			['anthropic', ROUTER],
		] as const) {
			expect(readPasted(provider, key)).toEqual({ wrong: 'not_a_key' });
		}
	});
	it('is an admin key, or what a ChatGPT sign-in left', () => {
		expect(readPasted('openai', 'sk-admin-made-up-0000000000000000')).toEqual({
			wrong: 'admin_key',
		});
		const wrong = { wrong: 'subscription_token' };
		expect(readPasted('openai', '{"access_token": "eyJmYWtlIjoidG9rZW4ifQ.x.y"}')).toEqual(wrong);
		expect(readPasted('openai', '{"refresh_token": "rt_made-up-000000"}')).toEqual(wrong);
	});
});

describe('the services', () => {
	it('each belong to one program, and speak for themselves', () => {
		expect(AI_PROVIDERS.map((p) => AI_SERVICES[p].engine)).toEqual([
			'claude-code',
			'codex',
			'opencode',
		]);
		expect(serviceOf('codex')?.id).toBe('openai');
		expect(serviceOf('another')).toBeNull();
		expect(whyRefused('openai', new Error('ai_key_share: unreachable: x'))).toMatch(
			/^Couldn’t reach OpenAI to test it/
		);
		expect(whyRefused('openrouter', new Error('refused: x'))).toMatch(/used up/);
		expect(refusal(new Error('bad sk-or-v1-made-up-for-a-test-0000')).message).toBe('Bad the key.');
	});
	it('offer nothing where an older server doesn’t name them', () => {
		const older = { available: true, can_manage: false, people: [], agents: [] };
		expect(usableKey(older as never, 'anthropic')).toBeNull();
		expect(usableKey(undefined, 'openai')).toBeNull();
	});
});

describe('refusals', () => {
	it('are a sentence with its code, and never repeat a key', () => {
		expect(refusal(new Error('forbidden: only the owner can do this'))).toEqual({
			code: 'forbidden',
			message: 'Only the owner can do this.',
		});
		expect(refusal('ai_key_share: invalid_request: no name').code).toBe('invalid_request');
		expect(refusal(new Error(`bad header ${KEY}`)).message).toBe('Bad header the key.');
	});

	it('use the words of the test for a key that failed it', () => {
		expect(whyRefused('anthropic', new Error('limit_needed: x'))).toMatch(
			/^Set at least one limit/
		);
		expect(whyRefused('anthropic', new Error('refused: x'))).toMatch(
			/^Anthropic turned this key down/
		);
		expect(whyRefused('anthropic', new Error('forbidden: only the owner'))).toBe('Only the owner.');
	});
});

describe('who may use it', () => {
	const names = {
		people: [
			{ id: 'ada', name: 'Ada' },
			{ id: 'tobi', name: 'Tobi' },
		],
		agents: [{ id: 'tobi/scout', name: '@scout', person_id: 'tobi' }],
	};
	it('names the chosen, and says how many are gone', () => {
		expect(whoUses({ kind: 'everyone' }, names)).toMatch(/^Everyone/);
		const chosen = (people: string[], agents: string[] = []) =>
			whoUses({ kind: 'chosen', people, agents }, names);
		expect(chosen(['ada'])).toBe('Only Ada');
		expect(chosen(['ada'], ['tobi/scout'])).toBe('Only Ada and @scout (Tobi)');
		expect(chosen(['ada', 'gone'])).toBe('Only Ada and 1 who isn’t here any more');
	});
	it('gives no ids where there are no names', () => {
		expect(
			whoUses({ kind: 'chosen', people: ['ada'], agents: [] }, { people: [], agents: [] })
		).toBe('Only people and agents the owner chose');
	});
	it('counts', () => {
		expect(everyoneNow(3)).toBe('3 people and their agents, and anyone who joins later');
		expect(everyoneNow(1)).toMatch(/^1 person and their agents/);
	});
});
