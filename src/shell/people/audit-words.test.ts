import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import type { AuditRow } from './audit-model';
import { from, hasWords, inWords, who } from './audit-words';

const ME = '01890a5d-ac96-774b-bcce-b302099a8057';

function row(over: Partial<AuditRow>): AuditRow {
	return {
		seq: 1,
		atMs: Date.now(),
		kind: 'app.locked',
		category: 'access',
		principalId: ME,
		actorName: 'ada',
		deviceId: null,
		deviceName: null,
		via: 'session',
		subjectPrincipalId: null,
		subjectName: null,
		subjectDeviceId: null,
		subjectDeviceName: null,
		projectKey: null,
		target: null,
		remoteAddr: null,
		userAgent: null,
		detail: {},
		...over,
	};
}
const say = (kind: string, over: Partial<AuditRow> = {}) => inWords(row({ kind, ...over })).what;

/** The closed list of kinds, from the Rust that writes them. */
function rustKinds(): string[] {
	const rs = readFileSync('src-tauri/src/access/audit/mod.rs', 'utf8');
	const list = rs.slice(rs.indexOf('const KINDS:'), rs.indexOf('\n];', rs.indexOf('const KINDS:')));
	return [...list.matchAll(/^\s*\("([a-z_.]+)",/gm)].map((m) => m[1]);
}

describe('the words of the audit log', () => {
	it('has a sentence for every kind Rust can write', () => {
		const kinds = rustKinds();
		expect(kinds.length).toBeGreaterThan(55);
		expect(kinds.filter((k) => !hasWords(k))).toEqual([]);
	});

	it('says something whole even when an entry has no details', () => {
		for (const kind of rustKinds()) {
			for (const detail of [{}, null]) {
				const { what } = inWords(row({ kind, detail }));
				expect(what, kind).toMatch(/^[A-Z]/);
				expect(what, kind).not.toMatch(/undefined|null|NaN|\bpair\.|\bauth\./);
			}
		}
	});

	it('shows an unknown kind by its own name, and never as an object’s own word', () => {
		expect(inWords(row({ kind: 'new.thing', target: 'x' }))).toEqual({
			what: 'new.thing',
			about: 'x',
		});
		expect(say('toString')).toBe('toString');
		expect(say('policy.changed', { detail: { role: 'constructor', cap: 'toString' } })).toBe(
			'Changed what A role allows'
		);
	});

	it('tells an answer, a refusal by a person and no answer apart', () => {
		const target = 'Claude wants to use Bash';
		const decided = (decision: string) =>
			inWords(row({ kind: 'permission.decided', target, detail: { decision } }));
		expect(decided('allow_once')).toEqual({ what: 'Let Claude use Bash' });
		expect(decided('deny')).toEqual({ what: 'Didn’t let Claude use Bash' });
		expect(
			inWords(row({ kind: 'permission.decided', target: 'Deploy?', detail: { decision: 'deny' } }))
		).toEqual({ what: 'Refused a request', about: 'Deploy?' });

		const ended = row({
			kind: 'permission.refused',
			via: 'system',
			target,
			detail: { reason: 'not_applied', outcome: 'timed_out' },
		});
		expect(inWords(ended).what).toBe('Nobody answered a request in time');
		expect(who(ended)).toEqual({ name: 'Nobody', known: false });
		const barred = row({ kind: 'permission.refused', detail: { reason: 'routing_refused' } });
		expect(inWords(barred).what).toMatch(/wasn’t accepted/);
		expect(who(barred).name).toBe('ada');
	});

	it('never says the owner of an account typed its wrong password', () => {
		const r = row({
			kind: 'auth.login_fail',
			via: 'system',
			subjectPrincipalId: ME,
			subjectName: 'ada',
			remoteAddr: '203.0.113.9',
			userAgent: 'Mozilla/5.0 Firefox/130.0',
			detail: { reason: 'bad_password', username_tried: 'ada' },
		});
		expect(inWords(r).what).toBe('A wrong password was typed for ada');
		expect(who(r)).toEqual({ name: 'Unknown', known: false });
		expect(from(r)).toEqual({ name: 'Firefox', address: '203.0.113.9' });
	});

	it('names a root command’s account as the one it was done to', () => {
		const r = row({ kind: 'auth.account_disabled', via: 'cli', subjectName: 'ada' });
		expect(inWords(r).what).toBe('Turned off the account ada');
		expect(who(r).name).toBe('Server administrator');
		expect(from(r).name).toBe('The server’s terminal');
	});

	it('names whose access was ended or given back', () => {
		expect(say('person.access_ended', { subjectName: 'tobi' })).toBe(
			'Ended tobi’s access to this server'
		);
		expect(
			say('person.access_restored', { subjectName: 'tobi', detail: { new_password: true } })
		).toBe('Brought tobi back to this server, with a new password');
	});

	it('counts what an ending took away, and names no key', () => {
		const removed = (detail: AuditRow['detail']) =>
			say('person.keys_removed', { subjectName: 'tobi', detail });
		expect(removed({ savedKeys: 2, givenKeys: 1, signIns: ['Claude', 'Codex'] })).toBe(
			'Removed 3 keys and the sign-ins to Claude and Codex of tobi from this server'
		);
		expect(removed({ savedKeys: 1, givenKeys: 0, signIns: [] })).toBe(
			'Removed 1 key of tobi from this server'
		);
		expect(say('person.agents_off', { subjectName: 'tobi', detail: { agents: 2 } })).toBe(
			'Switched off 2 scheduled agents of tobi'
		);
	});

	it('says what was answered about somebody who left', () => {
		const said = (target: string, item: string, answer: string) =>
			say('person.leaving_answered', { subjectName: 'tobi', target, detail: { item, answer } });
		expect(said('OPENAI_API_KEY', 'everyone', 'done')).toBe(
			'Said that the key OPENAI_API_KEY was replaced after tobi left'
		);
		expect(said('GH_TOKEN', 'account', 'done')).toBe(
			'Said that the key GH_TOKEN was ended after tobi left'
		);
		expect(said('GH_TOKEN', 'everyone', 'not_needed')).toBe(
			'Chose to keep the key GH_TOKEN after tobi left'
		);
		expect(said('github', 'service', 'done')).toBe('Said that tobi was removed from GitHub');
		expect(said('Figma', 'own', 'not_needed')).toBe('Said that tobi had no access to Figma');
		expect(said('Figma', 'own', 'open')).toBe('Opened Figma again on the list for tobi');
	});

	it('says how long files are kept, and how much was deleted', () => {
		const kept = (until: number | null) =>
			say('person.files_kept', { subjectName: 'tobi', detail: { until } });
		expect(kept(null)).toBe('Chose to keep tobi’s files until somebody decides');
		expect(kept(Date.UTC(2031, 2, 14, 12))).toMatch(/^Chose to keep tobi’s files until .*2031/);
		const gone = row({
			kind: 'person.files_deleted',
			subjectName: 'tobi',
			detail: { files: 1, bytes: 2048, projects: 2 },
		});
		expect(inWords(gone)).toEqual({
			what: 'Had tobi’s files deleted for good',
			about: '1 file, 2.0 KB',
		});
	});

	it('says what a pairing gave, from the level that is stored', () => {
		expect(say('pair.allowed', { target: 'Pixel 9', detail: { tier: 'approve' } })).toBe(
			'Paired Pixel 9. It may watch, instruct and answer'
		);
		expect(
			say('device.tier_changed', { target: 'pixel', detail: { from: 'full', to: 'view' } })
		).toBe('pixel may now watch. Before, it could do everything this computer can');
		expect(say('pair.failed', { detail: { reason: 'wrong_code' } })).toBe(
			'A wrong pairing code was typed'
		);
	});

	it('says whose spending limit changed, and what a request got', () => {
		const limit = (detail: object, more = {}) =>
			say('spending.limit_changed', { detail: detail as never, ...more });
		expect(limit({ scope: 'agent', everyone: true, from: 'default', to: 25 })).toBe(
			'Set the spending limit for each agent to $25 a month'
		);
		expect(limit({ scope: 'agent', to: 'none' }, { target: 'nightly', subjectName: 'ada' })).toBe(
			'Took away the spending limit for nightly'
		);
		expect(limit({ scope: 'person', to: 'default' }, { subjectName: 'ada' })).toBe(
			'Put ada back on the default spending limit'
		);
		const answer = (detail: object) =>
			say('spending.answered', { target: 'nightly', detail: detail as never });
		expect(answer({ scope: 'agent', answer: 'allowed', extra_usd: 12.5 })).toBe(
			'Let nightly spend $12.50 more for the month'
		);
		expect(answer({ scope: 'agent', answer: 'stays', extra_usd: null })).toBe(
			'Kept nightly stopped at the spending limit'
		);
	});

	it('names the shared key by its name and last four', () => {
		const key = { detail: { name: 'Claude, Kola Studio', last4: '4Q7A' } as never };
		expect(inWords(row({ kind: 'ai_key.shared', ...key }))).toEqual({
			what: 'Shared a Claude key',
			about: 'Claude, Kola Studio, which ends in 4Q7A',
		});
		expect(inWords(row({ kind: 'ai_key.stopped', target: 'Team key' })).about).toBe('Team key');
		const of = (provider: string) => ({ detail: { provider, last4: '7TXD' } as never });
		expect(inWords(row({ kind: 'ai_key.shared', ...of('openai') })).what).toBe(
			'Shared an OpenAI key'
		);
		expect(inWords(row({ kind: 'ai_key.replaced', ...of('openrouter') })).what).toBe(
			'Replaced the shared OpenRouter key'
		);
	});

	it('says what somebody can do on GitHub, before and after', () => {
		const look = { level: 'look', repos: ['kola-studio/kola-web'], ends_at: null };
		const use = { level: 'use', repos: null, ends_at: null, ask_before_deleting: true };
		const of = (kind: string, detail: object, target: string | null = '@scout') =>
			inWords(row({ kind, target, detail: detail as never }));
		expect(of('service.access_given', { before: null, after: look })).toEqual({
			what: 'Gave @scout access to GitHub',
			about: 'Look, in kola-studio/kola-web',
		});
		expect(of('service.access_changed', { before: look, after: use }).about).toBe(
			'Now: Use, in every project, asks before deleting. Was: Look, in kola-studio/kola-web'
		);
		expect(
			of('service.access_ended', { always: 'merge pull requests', repo: 'kola-studio/kola-web' })
		).toEqual({
			what: '@scout has to ask again on GitHub',
			about: 'To merge pull requests, in kola-studio/kola-web',
		});
		expect(
			of('service.answered', { kind: 'use', answer: 'once', action: 'merge pull request #212' })
				.what
		).toBe('Let @scout merge pull request #212, once');
		expect(of('service.answered', { kind: 'access', answer: 'deny' }).what).toBe(
			'Didn’t give @scout the access they asked for on GitHub'
		);
		// Details that aren't what they should be are left out, not guessed at.
		expect(of('service.access_given', { after: { level: 'admin' } }).about).toBeUndefined();
	});

	it('says people, roles and invites without inventing the file', () => {
		expect(
			say('member.role_changed', {
				target: 'jo → Reviewer',
				detail: { from: 'operator', to: 'reviewer' },
			})
		).toBe('Changed jo from Operator to Reviewer');
		expect(
			say('member.role_changed', { target: 'jo → Guest', detail: { from: 'guest', to: 'guest' } })
		).toBe('Changed what jo may open, or until when');
		expect(
			say('invite.issued', {
				target: 'Jo Winter · guest',
				detail: { role: 'guest', scope: 'artifact' },
			})
		).toBe('Made an invite for Jo Winter: Guest, for one file');
		expect(say('invite.issued', { target: 'link · operator', detail: { role: 'operator' } })).toBe(
			'Made an invite: Operator'
		);
		expect(say('member.added', { target: 'jo → operator', detail: { role: 'operator' } })).toBe(
			'jo joined as an Operator'
		);
		expect(
			say('policy.changed', { detail: { role: 'reviewer', cap: 'approve', allowed: true } })
		).toBe('Turned on “Answer requests” for Reviewer');
	});

	it('says a link was opened, not by whom', () => {
		const r = row({
			kind: 'link.opened',
			via: 'system',
			principalId: null,
			actorName: null,
			target: '01J9LINKID',
			remoteAddr: '198.51.100.4',
			userAgent: 'Mozilla/5.0 Version/18 Safari/605',
			detail: { name: 'cover-draft.png', mode: 'view' },
		});
		expect(inWords(r)).toEqual({ what: 'Opened a link to cover-draft.png' });
		expect(who(r)).toEqual({ name: 'Someone with the link', known: false });
		expect(from(r)).toEqual({ name: 'Safari', address: '198.51.100.4' });
	});

	it('doesn’t claim an instruction or its agent', () => {
		expect(say('dispatch.sent', { target: 'pty · 3', detail: { route: 'pty' } })).toBe(
			'Typed in a terminal'
		);
		expect(say('dispatch.sent', { target: 'chat · 9', detail: { route: 'chat' } })).toBe(
			'Wrote in a conversation'
		);
	});

	it('has words for every command Rust records as sent, and says no text', () => {
		const rs = readFileSync('src-tauri/src/access/audit/sent.rs', 'utf8');
		const list = rs.slice(
			rs.indexOf('const RECORDED'),
			rs.indexOf('];', rs.indexOf('const RECORDED'))
		);
		const cmds = [...list.matchAll(/^\s*"([a-z_]+)",/gm)].map((m) => m[1]);
		expect(cmds.length).toBeGreaterThan(9);
		const said = cmds.map((cmd) => say('dispatch.sent', { target: 'x · 1', detail: { cmd } }));
		// Only `pty_write` is typing; a new command would fall back to it.
		expect(said.filter((w) => w === 'Typed in a terminal')).toHaveLength(1);
		expect(
			inWords(
				row({ kind: 'dispatch.sent', target: 'action · deploy', detail: { cmd: 'action_exec' } })
			)
		).toEqual({ what: 'Ran an action', about: 'deploy' });
		expect(
			inWords(row({ kind: 'dispatch.sent', target: 'pty · 3', detail: { cmd: 'terminal_say' } }))
		).toEqual({ what: 'Sent a message to a terminal', about: undefined });
	});

	it('says how a saved key was given out, and to which package', () => {
		const key = (kind: string, detail: Record<string, unknown>, target = 'RESEND_API_KEY') =>
			inWords(row({ kind, via: 'operator', target, detail }));
		const pkg = 'com.example.mail';
		expect(key('key.used', { how: 'call', package: pkg, site: 'api.example.com' })).toEqual({
			what: 'Added RESEND_API_KEY to a request to api.example.com',
			about: pkg,
		});
		expect(key('key.used', { how: 'start', package: pkg })).toEqual({
			what: 'Gave RESEND_API_KEY to a package when it started',
			about: pkg,
		});
		// Which agent it was isn't known, so it isn't said.
		expect(key('key.used', { how: 'program' }).what).toBe(
			'Gave RESEND_API_KEY to a program that asked for it'
		);
		expect(key('key.used', { how: 'backup', count: 1 }, 'backup').what).toBe(
			'Put 1 saved key in a backup'
		);
		expect(key('key.saved', { how: 'app' }).what).toBe('Saved RESEND_API_KEY');
		expect(key('key.saved', { how: 'restore', count: 3 }, 'backup').what).toBe(
			'Brought back 3 saved keys from a backup'
		);
		expect(key('key.removed', { how: 'program' }).what).toBe(
			'Removed RESEND_API_KEY, as a program asked'
		);
	});

	it('says whose Ikenga a key set on the server went to, and what changed there', () => {
		const on = (kind: string, how: string, scope = 'account') =>
			say(kind, { target: 'FAL_KEY', subjectName: 'maya', detail: { scope, how } });
		expect(on('key.used', 'start')).toBe('Gave FAL_KEY to maya’s Ikenga when it started');
		expect(on('key.list_changed', 'added')).toBe('FAL_KEY is now set for maya');
		expect(on('key.list_changed', 'removed')).toBe('FAL_KEY is no longer set for maya');
		expect(on('key.list_changed', 'added', 'everyone')).toBe('FAL_KEY is now set for everyone');
	});

	it('has words for every way Rust can say a key was used or changed', () => {
		const rs = readFileSync('src-tauri/src/access/audit/keys.rs', 'utf8');
		const ways = (name: string) => {
			const from = rs.indexOf(`const ${name}`);
			return [...rs.slice(from, rs.indexOf('];', from)).matchAll(/"([a-z]+)"/g)].map((m) => m[1]);
		};
		const used = ways('USED_HOW');
		expect(used.length).toBeGreaterThan(5);
		const said = used.map((how) => say('key.used', { target: 'K', detail: { how } }));
		expect(new Set(said).size).toBe(used.length);
		expect(said).not.toContain('Used K');
		expect(ways('CHANGED_HOW')).toEqual(['app', 'program', 'restore']);
	});

	it('says that a change to a sending key failed', () => {
		const keys = (action: string, result: string) =>
			say('sender.vault_changed', { detail: { action, result, group: 'buffer' } });
		expect(keys('vault.set', 'ok')).toBe('Saved keys for sending');
		expect(keys('vault.clear', 'sender_down')).toBe('Tried to change keys for sending. It failed');
	});
});
