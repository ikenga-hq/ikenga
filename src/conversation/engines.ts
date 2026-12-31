// What can hold a conversation, whether it can right now, and who is behind
// it (docs/chat/spec.md §5.6).
import { useEffect, useState } from 'react';

import { agentUnavailableText } from '@/lib/agent-unavailable';
import { type DetectedAgent, detectAgents } from '@/lib/tauri-cmd';
import { CLAUDE_EFFORTS } from '@/lib/settings/claude-start';
import { SKIP } from './modes';

/** What the server can hold a conversation with, and the modes and
 *  efforts each offers before one exists to ask (each driver's `capabilities` in
 *  `session_host`). */
export const ENGINES: Record<
	string,
	{ modes: string[]; setModel: boolean; efforts: readonly string[] }
> = {
	'claude-code': {
		modes: ['default', 'plan', 'auto', 'autoReview', SKIP],
		setModel: true,
		efforts: CLAUDE_EFFORTS,
	},
	opencode: { modes: ['default', 'plan', 'auto', SKIP], setModel: true, efforts: [] },
	codex: { modes: ['default', 'plan', 'auto', SKIP], setModel: true, efforts: CLAUDE_EFFORTS },
};

/** What to run in a terminal to sign in. */
export const SIGN_IN: Record<string, string> = {
	'claude-code': 'claude',
	opencode: 'opencode auth login',
	codex: 'codex login',
};

/** The modes that go along to another engine. Any other one becomes Ask first
 *  (`GO_ALONG` in `session_host/session.rs`). */
export const GOES_ALONG: readonly string[] = ['default', 'auto', 'plan'];

/** Why an engine can't be used now, from what detection found, or `null`.
 *  `shares`: who had this conversation on a shared key, which needs no sign-in
 *  of one's own. */
export function whyNot(
	engine: string,
	found: readonly DetectedAgent[],
	shares: readonly string[] = []
): string | null {
	const agent = found.find((a) => a.id === engine);
	if (!agent) return 'Not installed on the computer that runs Ikenga.';
	if (agent.unavailable) return agentUnavailableText(agent);
	if (agent.authed === false && !shares.includes(engine)) {
		return `Not signed in. Run ${SIGN_IN[engine]} in a terminal on the computer that runs Ikenga.`;
	}
	return null;
}

/** What is known of the engines, asked again each time it is `wanted`. The
 *  last answer stays until the next one. */
export function useEngines(wanted: boolean): {
	found: readonly DetectedAgent[] | null;
	failed: boolean;
} {
	const [got, setGot] = useState<{ found: DetectedAgent[] | null; failed: boolean }>({
		found: null,
		failed: false,
	});
	useEffect(() => {
		if (!wanted) return;
		let here = true;
		detectAgents().then(
			(found) => here && setGot({ found, failed: false }),
			() => here && setGot((was) => ({ found: was.found, failed: true }))
		);
		return () => {
			here = false;
		};
	}, [wanted]);
	return got;
}

/** As OpenCode calls them. The rest go by the name they have there. */
const COMPANIES: Record<string, string> = {
	'amazon-bedrock': 'Amazon',
	anthropic: 'Anthropic',
	azure: 'Microsoft',
	deepseek: 'DeepSeek',
	'github-copilot': 'GitHub',
	google: 'Google',
	'google-vertex': 'Google',
	groq: 'Groq',
	mistral: 'Mistral',
	openai: 'OpenAI',
	opencode: 'OpenCode',
	openrouter: 'OpenRouter',
	xai: 'xAI',
};

/** Who a conversation goes to with this model, as far as its name says. The
 *  engine's own settings can send it elsewhere, so say "normally". */
export function companyOf(engine: string, model: string | null): string | null {
	if (engine === 'claude-code') return 'Anthropic';
	if (engine === 'codex') return 'OpenAI';
	if (!model?.includes('/')) return null;
	const provider = model.slice(0, model.indexOf('/'));
	return COMPANIES[provider] ?? provider;
}
