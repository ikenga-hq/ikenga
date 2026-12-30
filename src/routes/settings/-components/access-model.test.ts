import { describe, expect, it } from 'vitest';

import type { AccessOverview, KeyAsk, KeyLastUse, SavedKey } from '@/lib/access/client';
import {
	type AccessRow,
	accessView,
	can,
	lastUse,
	matchesPattern,
	placeWords,
	serviceOf,
	whyNot,
} from './access-model';

const key = (name: string, over: Partial<SavedKey> = {}): SavedKey => ({
	name,
	scope: 'workspace',
	scopeId: null,
	...over,
});
const ask = (name: string, over: Partial<KeyAsk> = {}): KeyAsk => ({
	key: name,
	way: 'call',
	state: 'can',
	from: key(name),
	...over,
});
const pkg = (name: string, asks: KeyAsk[], mentions: string[] = []) => ({
	id: `com.example.${name.toLowerCase()}`,
	name,
	projectId: null,
	asks,
	mentions,
});
const facts = (over: Partial<AccessOverview> = {}): AccessOverview => ({
	keys: [],
	locked: false,
	packages: [],
	unread: [],
	agents: [],
	...over,
});
const grid = (f: AccessOverview, supabase = false) => {
	const view = accessView(f, [], supabase);
	return Object.fromEntries(
		view.rows.map((r: AccessRow) => [
			r.name,
			Object.fromEntries(view.services.map((s) => [s.name, can(r, s)])),
		])
	);
};

describe('which service a key belongs to', () => {
	it('knows the usual names, and the ones teams use instead', () => {
		expect(serviceOf('GITHUB_TOKEN')).toBe('github');
		expect(serviceOf('GH_TOKEN')).toBe('github');
		expect(serviceOf('VITE_SUPABASE_ANON_KEY')).toBe('supabase');
		expect(serviceOf('OPENROUTER_API_KEY')).toBe('openrouter');
		expect(serviceOf('MADE_UP_KEY')).toBe('other');
	});

	it('puts GitHub and the AI accounts first, and keys it doesn’t know last', () => {
		const names = [
			'MADE_UP_KEY',
			'RESEND_API_KEY',
			'OPENAI_API_KEY',
			'ANTHROPIC_API_KEY',
			'GH_TOKEN',
		];
		const view = accessView(facts({ keys: names.map((n) => key(n)) }), [], false);
		expect(view.services.map((s) => s.name)).toEqual([
			'GitHub',
			'Anthropic',
			'OpenAI',
			'Resend',
			'Other keys',
		]);
		expect(view.unused).toContain('OpenRouter');
		expect(view.unused).not.toContain('Other keys');
	});
});

describe('who can use what', () => {
	it('gives agents what is saved, and packages only what reaches them', () => {
		const f = facts({
			keys: [key('RESEND_API_KEY'), key('GITHUB_TOKEN')],
			agents: [{ name: 'lead', projects: 2 }],
			packages: [
				pkg('Mail', [ask('RESEND_API_KEY')]),
				pkg('Pay', [ask('STRIPE_SECRET_KEY', { state: 'missing', from: null })]),
				pkg('Fork', [ask('GITHUB_TOKEN', { state: 'untrusted', from: null })]),
				pkg('Notes', [], ['GITHUB_*']),
				pkg('Clock', []),
			],
		});
		expect(grid(f)).toEqual({
			You: { GitHub: 'can', Resend: 'can', Stripe: 'none' },
			'@lead': { GitHub: 'can', Resend: 'can', Stripe: 'none' },
			Mail: { GitHub: 'none', Resend: 'can', Stripe: 'none' },
			Pay: { GitHub: 'none', Resend: 'none', Stripe: 'missing' },
			Fork: { GitHub: 'held', Resend: 'none', Stripe: 'none' },
			// It names the key, and nothing says how it would get it.
			Notes: { GitHub: 'unsure', Resend: 'none', Stripe: 'none' },
		});
		expect(accessView(f, [], false).without).toEqual(['Clock']);
	});

	it('says yes when one of two ways works', () => {
		const f = facts({
			keys: [key('RESEND_API_KEY')],
			packages: [
				pkg('Mail', [
					ask('RESEND_API_KEY', { way: 'page', state: 'missing', from: null }),
					ask('RESEND_API_KEY'),
				]),
			],
		});
		expect(grid(f).Mail).toEqual({ Resend: 'can' });
	});

	it('counts Supabase’s settings as yours, not as a saved key agents can ask for', () => {
		const f = facts({ agents: [{ name: 'lead', projects: 1 }] });
		expect(grid(f, true)).toEqual({ You: { Supabase: 'can' }, '@lead': { Supabase: 'none' } });
	});

	it('a pattern alone brings no service in', () => {
		const view = accessView(facts({ packages: [pkg('Notes', [], ['*'])] }), [], false);
		expect(view.services).toEqual([]);
		const named = accessView(facts({ packages: [pkg('Notes', [], ['NOTES_KEY'])] }), [], false);
		expect(named.services.map((s) => s.name)).toEqual(['Other keys']);
	});
});

it('finds when a key was last given out, by its place and by package', () => {
	const use = (over: Partial<KeyLastUse>): KeyLastUse => ({
		key: 'K',
		scope: 'workspace',
		scopeId: null,
		package: null,
		atMs: 1,
		...over,
	});
	const last = [
		use({ atMs: 5, package: 'com.a' }),
		use({ atMs: 9 }),
		use({ atMs: 20, scope: 'project', scopeId: 'p1' }),
	];
	expect(lastUse(last, key('K'))).toBe(9);
	expect(lastUse(last, key('K'), 'com.a')).toBe(5);
	expect(lastUse(last, key('K'), 'com.b')).toBeNull();
	expect(lastUse(last, key('J'))).toBeNull();
});

it('reads patterns as packages write them, and nothing else in them', () => {
	expect(matchesPattern('RESEND_*', 'RESEND_API_KEY')).toBe(true);
	expect(matchesPattern('?EY', 'KEY')).toBe(true);
	expect(matchesPattern('A.B', 'AXB')).toBe(false);
	expect(matchesPattern('(', 'KEY')).toBe(false);
});

it('says where a key is kept and why a package doesn’t get one', () => {
	const nameOf = {
		project: (id: string) => (id === 'p1' ? 'Kola' : null),
		pkg: () => null,
	};
	expect(placeWords(key('K'), nameOf)).toBe('For every project');
	expect(placeWords(key('K', { scope: 'none' }), nameOf)).toBe('For every project');
	expect(placeWords(key('K', { scope: 'project', scopeId: 'p1' }), nameOf)).toBe(
		'Only for the project Kola'
	);
	expect(placeWords(key('K', { scope: 'package', scopeId: 'com.x' }), nameOf)).toBe(
		'Only for com.x'
	);
	expect(whyNot(ask('K'))).toBeNull();
	expect(whyNot(ask('K', { state: 'untrusted' }))).toMatch(/isn’t built in or signed/);
});
