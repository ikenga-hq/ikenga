// Which agent runs in a terminal, by its foreground process. The host decides
// again when something is sent (`server/shared/terminal_say.rs`).

import type { ForegroundProcess } from '@/lib/tauri-cmd';

/** Agent CLIs the dispatch bar may type into. */
export const AGENT_CLIS = ['claude', 'codex', 'agy', 'opencode', 'pi'] as const;
export type AgentCli = (typeof AGENT_CLIS)[number];

/** Runtimes an agent CLI is commonly launched through (`node …/cli.js`). */
const WRAPPER_RUNTIMES = new Set(['node', 'nodejs', 'bun', 'deno']);
/** Package launchers whose first positional argument is the package to run. */
const PACKAGE_LAUNCHERS = new Set(['npx', 'bunx', 'pnpx']);

/** Package-path fragments that identify an agent CLI's entry script. */
const PACKAGE_HINTS: ReadonlyArray<[string, AgentCli]> = [
	['/@anthropic-ai/claude-code/', 'claude'],
	['/@openai/codex/', 'codex'],
	['/opencode-ai/', 'opencode'],
	['/pi-coding-agent/', 'pi'],
];

/** npm package names of the agent CLIs (for `npx <pkg>`). */
const PACKAGE_NAMES: Readonly<Record<string, AgentCli>> = {
	'@anthropic-ai/claude-code': 'claude',
	'@openai/codex': 'codex',
	'opencode-ai': 'opencode',
	'@mariozechner/pi-coding-agent': 'pi',
};

function basenameOf(token: string): string {
	const base = token.split(/[\\/]/).pop() ?? '';
	return base
		.toLowerCase()
		.replace(/^\./, '')
		.replace(/\.(m?js|cjs|ts|exe)$/, '');
}

/** An exact agent name, or the codex native binary (`codex-x86_64-…`). */
function agentFromName(token: string): AgentCli | null {
	const name = basenameOf(token);
	if ((AGENT_CLIS as readonly string[]).includes(name)) return name as AgentCli;
	if (name.startsWith('codex-')) return 'codex';
	return null;
}

function agentFromScript(token: string): AgentCli | null {
	const path = token.replace(/\\/g, '/').toLowerCase();
	for (const [hint, agent] of PACKAGE_HINTS) if (path.includes(hint)) return agent;
	return agentFromName(token);
}

/**
 * The agent CLI a terminal's foreground process is, or `null` for anything
 * else (a shell, an editor, an unknown process, no foreground). Fail-closed:
 * only the process name, or — for a node/bun/deno wrapper — the script it
 * runs (and an npx/bunx package after it), is matched; arbitrary later
 * arguments never are, so `bash -c claude` or `node build.js codex` is not an
 * agent.
 */
export function agentCliOf(fg: ForegroundProcess | null | undefined): AgentCli | null {
	if (!fg) return null;
	const direct = agentFromName(fg.name);
	if (direct) return direct;
	const runtime = basenameOf(fg.name);
	const argv0 = fg.args[0] ? basenameOf(fg.args[0]) : '';
	if (!WRAPPER_RUNTIMES.has(runtime) && !WRAPPER_RUNTIMES.has(argv0)) return null;
	// The positional arguments after the runtime itself (flags skipped; deno's
	// `run` subcommand skipped).
	const positional = fg.args.slice(1).filter((a) => !a.startsWith('-'));
	if (positional[0] === 'run' && (runtime === 'deno' || argv0 === 'deno')) positional.shift();
	const script = positional[0];
	if (!script) return null;
	if (PACKAGE_LAUNCHERS.has(basenameOf(script))) {
		// `npx @openai/codex@latest` — the package name, version dropped.
		const pkg = positional[1]?.replace(/(.)@[^/@]*$/, '$1').toLowerCase();
		if (!pkg) return null;
		return PACKAGE_NAMES[pkg] ?? (pkg.includes('/') ? null : agentFromName(pkg));
	}
	return agentFromScript(script);
}

/** Agents whose screen Ikenga can't read: it can't tell whether one is asking
 *  something. */
export const cantTell = (agent: string | null | undefined): boolean =>
	['agy', 'antigravity', 'antigravity-cli', 'pi', 'cursor-agent'].includes(agent ?? '');

export const CANT_TELL =
	'Ikenga can’t tell whether this agent is asking you something. If it is, this may answer it.';
