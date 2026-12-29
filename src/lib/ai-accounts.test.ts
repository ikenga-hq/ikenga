import { describe, expect, it } from 'vitest';

import { howMany, readPasted, refusal, whoUses, whyRefused } from './ai-accounts';

// Made up, like every key in these tests.
const KEY = 'sk-ant-api03-made-up-for-a-test-0000000000-4Q7A';

describe('what was pasted', () => {
	it('is a Console key, also when it was wrapped or quoted', () => {
		expect(readPasted(KEY)).toEqual({ key: KEY });
		expect(readPasted(`  "${KEY.slice(0, 20)}\n${KEY.slice(20)}"\n`)).toEqual({ key: KEY });
	});

	it('is a token from a subscription, wherever it stands in the text', () => {
		const wrong = { wrong: 'subscription_token' };
		expect(readPasted('sk-ant-oat01-made-up-0000000000000000')).toEqual(wrong);
		expect(readPasted('sk-ant-ort01-made-up-0000000000000000')).toEqual(wrong);
		expect(readPasted('export CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-made-\nup-000')).toEqual(wrong);
		expect(readPasted('{"accessToken":"sk-ant-oat01-made-up-0000000"}')).toEqual(wrong);
	});

	it('is an admin key, or no key at all', () => {
		expect(readPasted('sk-ant-admin01-made-up-000000000000')).toEqual({ wrong: 'admin_key' });
		expect(readPasted('sk-proj-made-up-0000000000000000')).toEqual({ wrong: 'not_a_key' });
		expect(readPasted('my password')).toEqual({ wrong: 'not_a_key' });
		expect(readPasted('sk-ant-api03')).toEqual({ wrong: 'not_a_key' });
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
		expect(whyRefused(new Error('limit_needed: x'))).toMatch(/^Set at least one limit/);
		expect(whyRefused(new Error('refused: x'))).toMatch(/^Anthropic turned this key down/);
		expect(whyRefused(new Error('forbidden: only the owner'))).toBe('Only the owner.');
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
		expect(howMany(3, 4)).toBe('3 people and their 4 agents');
		expect(howMany(1, 1)).toBe('1 person and 1 agent');
		expect(howMany(2, 0)).toBe('2 people');
	});
});
