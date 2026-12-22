// The coding agents first run knows, and what it can say about them. No React
// here, so the rules are tested on their own.

import { agentUnavailableText } from '@/lib/agent-unavailable';
import type { AgentDetectEntry, AgentDetectMap } from '@/lib/shell/use-agent-detect';
import type { DetectedAgent } from '@/lib/tauri-cmd';
import type { AgentEngineKind } from '@/terminal/claude-wrap';

export interface KnownEngine {
	/** The id `detect_agent` answers to. */
	id: string;
	name: string;
	about: string;
	guide: string;
	/** Installs it, on every platform. */
	install?: string;
	/** What signs it in, after the program's own path. Absent: it has no sign-in. */
	signIn?: readonly string[];
	/** How Ikenga starts it with an instruction. Absent: it opens without one. */
	starts?: AgentEngineKind;
}

/** In the order first run prefers them. */
export const ENGINES: readonly KnownEngine[] = [
	{
		id: 'claude-code',
		name: 'Claude Code',
		about: 'By Anthropic',
		guide: 'https://docs.anthropic.com/en/docs/claude-code',
		install: 'npm install -g @anthropic-ai/claude-code',
		signIn: ['login'],
		starts: 'claude',
	},
	{
		id: 'codex',
		name: 'Codex',
		about: 'By OpenAI',
		guide: 'https://platform.openai.com/docs/guides/codex',
		install: 'npm install -g @openai/codex',
		signIn: ['login'],
		starts: 'codex',
	},
	{
		id: 'gemini',
		name: 'Gemini CLI',
		about: 'By Google',
		guide: 'https://github.com/google-gemini/gemini-cli',
		install: 'npm install -g @google/gemini-cli',
		// It has no sign-in command: it asks when it opens.
		signIn: [],
		starts: 'gemini',
	},
	{
		id: 'cursor-agent',
		name: 'Cursor Agent',
		about: 'By Cursor',
		guide: 'https://docs.cursor.com/en/cli',
		signIn: ['login'],
	},
	{
		id: 'opencode',
		name: 'OpenCode',
		about: 'Open source, works with many models',
		guide: 'https://opencode.ai',
		install: 'npm install -g opencode-ai',
		signIn: ['auth', 'login'],
	},
	{
		id: 'pi',
		name: 'Pi',
		about: 'Open source, works with many models',
		guide: 'https://github.com/earendil-works/pi',
		install: 'npm install -g @earendil-works/pi-coding-agent',
		signIn: [],
	},
	{
		id: 'ollama',
		name: 'Ollama',
		about: 'Local models',
		guide: 'https://ollama.com',
	},
];

export const ENGINE_IDS = ENGINES.map((e) => e.id);
/** Looking for every engine at once calls Gemini `gemini-cli`; the app stores
 *  and starts it as `gemini`. These go from one to the other. */
export const storedEngineId = (id: string) => (id === 'gemini-cli' ? 'gemini' : id);
export const listedEngineId = (id: string) => (id === 'gemini' ? 'gemini-cli' : id);
/** A program the person pointed at by its path. */
export const CUSTOM_ENGINE = 'custom';

export function customAgent(path: string): DetectedAgent {
	return {
		id: CUSTOM_ENGINE,
		display: path.split(/[/\\]/).pop() || path,
		executable_path: path,
		version: null,
		authed: null,
		auth_hint: null,
		capabilities: {
			streaming: true,
			tool_use: false,
			thinking: false,
			artifacts: false,
			mcp: false,
			session_resume: false,
		},
	};
}

/** What is stored about the chosen engine; Settings › Engines reads it too. */
export interface EngineChoice {
	agentId: string;
	display?: string;
	executablePath?: string;
	version?: string | null;
	authed?: boolean | null;
}

export function engineToPayload(agent: DetectedAgent): EngineChoice {
	return {
		agentId: agent.id,
		display: agent.display,
		executablePath: agent.executable_path,
		version: agent.version,
		authed: agent.authed,
	};
}

export function engineName(id: string): string {
	return ENGINES.find((e) => e.id === id)?.name ?? id;
}

export type EngineState =
	| { kind: 'checking' }
	| { kind: 'ready' | 'signed-out'; agent: DetectedAgent }
	/** Every check answered, and none is here. */
	| { kind: 'none' }
	/** At least one check failed and none that answered is here. */
	| { kind: 'unknown'; why: string };

const found = (e: AgentDetectEntry | undefined) => (e?.status === 'detected' ? e.agent : undefined);
const stateOf = (agent: DetectedAgent): EngineState => ({
	kind: agent.authed === false ? 'signed-out' : 'ready',
	agent,
});

/**
 * The engine the page is about. The person's own choice if it is here;
 * otherwise the first in order that is signed in, then the first that is here
 * at all. Never settles while an earlier one could still turn up.
 */
export function engineState(
	results: AgentDetectMap,
	stored: string | null,
	custom: DetectedAgent | null
): EngineState {
	const chosen = stored && storedEngineId(stored);
	if (chosen === CUSTOM_ENGINE && custom) return { kind: 'ready', agent: custom };
	if (chosen && ENGINE_IDS.includes(chosen)) {
		if ((results[chosen]?.status ?? 'pending') === 'pending') return { kind: 'checking' };
		const mine = found(results[chosen]);
		if (mine) return stateOf(mine);
	}
	for (const id of ENGINE_IDS) {
		if ((results[id]?.status ?? 'pending') === 'pending') return { kind: 'checking' };
		const agent = found(results[id]);
		if (agent && agent.authed !== false) return stateOf(agent);
	}
	const signedOut = ENGINE_IDS.map((id) => found(results[id])).find(Boolean);
	if (signedOut) return stateOf(signedOut);
	const why = uncheckedReason(results);
	return why ? { kind: 'unknown', why } : { kind: 'none' };
}

function uncheckedReason(results: AgentDetectMap): string | null {
	for (const id of ENGINE_IDS) {
		const e = results[id];
		if (e?.status === 'unavailable') return agentUnavailableText(e.agent) ?? e.error ?? null;
	}
	for (const id of ENGINE_IDS) {
		const e = results[id];
		if (e?.status === 'unknown') return `${engineName(id)}: ${e.error ?? 'the check failed'}`;
	}
	return null;
}

/** One engine's state in a few words, for the list. */
export function engineWords(entry: AgentDetectEntry | undefined): string {
	switch (entry?.status) {
		case 'detected':
			return entry.agent?.authed === false
				? 'Not signed in'
				: entry.agent?.authed === true
					? 'Ready'
					: 'Installed';
		case 'missing':
			return 'Not installed';
		case 'unknown':
		case 'unavailable':
			return "Couldn't check";
		default:
			return 'Checking…';
	}
}
