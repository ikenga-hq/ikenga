import { describe, expect, it } from 'vitest';

import type { AgentDetectEntry, AgentDetectMap } from '@/lib/shell/use-agent-detect';
import type { DetectedAgent } from '@/lib/tauri-cmd';

import { customAgent, ENGINE_IDS, engineState, engineWords } from './engines';

const agent = (id: string, over: Partial<DetectedAgent> = {}): AgentDetectEntry => ({
	status: 'detected',
	agent: { ...customAgent(`/bin/${id}`), id, display: id, authed: true, ...over },
});
const all = (over: AgentDetectMap = {}, rest: AgentDetectEntry = { status: 'missing' }) => ({
	...Object.fromEntries(ENGINE_IDS.map((id) => [id, rest])),
	...over,
});

describe('engineState', () => {
	it('prefers one that is signed in over an earlier one that is not', () => {
		const s = engineState(
			all({ 'claude-code': agent('claude-code', { authed: false }), codex: agent('codex') }),
			null,
			null
		);
		expect(s).toMatchObject({ kind: 'ready', agent: { id: 'codex' } });
	});

	it('says signed out only when none is signed in', () => {
		const s = engineState(all({ codex: agent('codex', { authed: false }) }), null, null);
		expect(s).toMatchObject({ kind: 'signed-out', agent: { id: 'codex' } });
	});

	it('an unknown sign-in is not "signed out"', () => {
		expect(engineState(all({ pi: agent('pi', { authed: null }) }), null, null).kind).toBe('ready');
	});

	it('waits for an earlier engine, but not for a later one', () => {
		const wait: AgentDetectEntry = { status: 'pending' };
		expect(engineState(all({ 'claude-code': wait, codex: agent('codex') }), null, null).kind).toBe(
			'checking'
		);
		expect(
			engineState(all({ 'claude-code': agent('claude-code'), gemini: wait }), null, null).kind
		).toBe('ready');
		expect(engineState({}, null, null).kind).toBe('checking');
	});

	it("keeps the person's own choice, signed in or not, and moves on if it is gone", () => {
		const both = all({
			'claude-code': agent('claude-code'),
			codex: agent('codex', { authed: false }),
		});
		expect(engineState(both, 'codex', null)).toMatchObject({
			kind: 'signed-out',
			agent: { id: 'codex' },
		});
		expect(engineState(both, 'gemini', null)).toMatchObject({ agent: { id: 'claude-code' } });
		// What the old wizard stored for "continue offline".
		expect(engineState(both, 'engine-noop', null)).toMatchObject({ agent: { id: 'claude-code' } });
		expect(engineState(all(), 'custom', customAgent('/opt/x'))).toMatchObject({
			kind: 'ready',
			agent: { executable_path: '/opt/x' },
		});
	});

	it('none found and couldn’t check are different answers', () => {
		expect(engineState(all(), null, null)).toEqual({ kind: 'none' });
		expect(
			engineState(all({ codex: { status: 'unknown', error: 'timed out' } }), null, null)
		).toEqual({ kind: 'unknown', why: 'Codex: timed out' });
		const wsl: AgentDetectEntry = {
			status: 'unavailable',
			agent: {
				...customAgent('claude (WSL)'),
				unavailable: { kind: 'wsl', reason: 'no distro' },
			} as DetectedAgent,
		};
		expect(engineState(all({ gemini: wsl }), null, null)).toEqual({
			kind: 'unknown',
			why: 'WSL unavailable — no distro',
		});
	});
});

it('names each state in a few words', () => {
	expect(
		[undefined, 'missing', 'unknown', 'unavailable'].map((s) =>
			engineWords(s ? { status: s as 'missing' } : undefined)
		)
	).toEqual(['Checking…', 'Not installed', "Couldn't check", "Couldn't check"]);
	expect(engineWords(agent('x', { authed: null }))).toBe('Installed');
});
