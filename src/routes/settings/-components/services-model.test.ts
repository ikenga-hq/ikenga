import { describe, expect, it } from 'vitest';

import { listNames, type ServiceFacts, saveAs, serviceViews } from './services-model';

const pkg = (display: string, keys: string[], supabase = false) => ({
	pkgId: display,
	display,
	enabled: true,
	manifest: {
		id: display,
		capabilities: supabase ? { supabase: { required: true } } : null,
		permissions: { 'vault.keys': keys },
	},
});
const facts = (over: Partial<ServiceFacts> = {}): ServiceFacts => ({
	installed: [],
	keys: [],
	keysWhy: null,
	supabase: 'not_configured',
	supabaseWhy: null,
	...over,
});
const state = (f: ServiceFacts) =>
	Object.fromEntries(serviceViews(f).map((v) => [v.def.id, v.state]));

describe('the state of each service', () => {
	it('lists every service, used or not', () => {
		expect(state(facts())).toEqual({
			supabase: 'not_used',
			resend: 'not_used',
			listmonk: 'not_used',
			twenty: 'not_used',
			stripe: 'not_used',
			anthropic: 'not_used',
			openai: 'not_used',
			openrouter: 'not_used',
			aimlapi: 'not_used',
			github: 'not_used',
			linear: 'not_used',
		});
	});

	it('knows a key by the other names teams give it', () => {
		const f = facts({ installed: [pkg('Issues', ['GH_TOKEN'])], keys: ['GITHUB_PAT'] });
		const github = serviceViews(f).find((v) => v.def.id === 'github')!;
		expect(github).toMatchObject({
			state: 'set_up',
			usedBy: ['Issues'],
			savedKeys: ['GITHUB_PAT'],
		});
		// A new value replaces the saved one instead of adding a second.
		const [field] = github.def.fields;
		expect(saveAs(field, github.savedKeys)).toBe('GITHUB_PAT');
		expect(saveAs(field, [])).toBe('GITHUB_TOKEN');
	});

	it('needs a key when something installed asks for it', () => {
		const f = facts({ installed: [pkg('Outbound', ['RESEND_API_KEY']), pkg('Tasks', [], true)] });
		const views = serviceViews(f);
		const resend = views.find((v) => v.def.id === 'resend')!;
		expect(resend).toMatchObject({
			state: 'key_missing',
			usedBy: ['Outbound'],
			missing: ['API key'],
			saved: false,
		});
		expect(views.find((v) => v.def.id === 'supabase')).toMatchObject({
			state: 'key_missing',
			usedBy: ['Tasks'],
		});
	});

	it('is set up once every required key is saved, whoever uses it', () => {
		const f = facts({ keys: ['RESEND_API_KEY', 'LISTMONK_URL'], supabase: 'configured' });
		expect(state(f)).toMatchObject({
			resend: 'set_up',
			supabase: 'set_up',
			// Half set up: the login is still missing.
			listmonk: 'key_missing',
		});
		const listmonk = serviceViews(f).find((v) => v.def.id === 'listmonk')!;
		expect(listmonk).toMatchObject({ saved: true, savedKeys: ['LISTMONK_URL'] });
		expect(listmonk.missing).toEqual(['Basic auth']);
	});

	it('an optional key doesn’t hold a service back', () => {
		expect(state(facts({ keys: ['STRIPE_SECRET_KEY'] })).stripe).toBe('set_up');
	});

	it('says it couldn’t tell, never "missing", when the secrets can’t be read', () => {
		const f = facts({
			installed: [pkg('Outbound', ['RESEND_API_KEY'])],
			keys: null,
			keysWhy: 'your secrets are locked',
		});
		const resend = serviceViews(f).find((v) => v.def.id === 'resend')!;
		expect(resend).toMatchObject({
			state: 'unknown',
			why: 'your secrets are locked',
			missing: [],
			saved: false,
		});
		// Nothing uses Stripe, so there is nothing to tell.
		expect(state(f).stripe).toBe('not_used');
	});
});

it('joins names the way people say them', () => {
	expect(listNames([])).toBe('');
	expect(listNames(['A'])).toBe('A');
	expect(listNames(['A', 'B', 'C'])).toBe('A, B and C');
});
