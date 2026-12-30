/**
 * Build the argv vector that `Pty.spawn` / `createTerminalSession` expects for
 * "open AI agent in a terminal" affordances. Wraps agent CLI invocations
 * (`claude`, `agy`, `codex`, `gemini`) in a shell script that runs them once,
 * prints the exit code on non-zero, then drops the user back into an interactive
 * shell so the PTY survives any failure mode (stale resume id, tool error, success).
 *
 * Used by: session-detail "Open in terminal", new-session dialog Terminal
 * mode, /claude route, and New Tab / Dock terminal affordances.
 */

import { type ModelRole, resolveClaudeModel } from '@/lib/model-catalog';
import { isWindows } from '@/lib/platform';
import type { AiAccount } from '@/lib/tauri-cmd';
import { isRemoteWebSession } from '@/lib/transport';
import { getClaudeSettingsPathSync } from './claude-settings';

export type AgentEngineKind = 'claude' | 'antigravity' | 'codex' | 'gemini';

export interface AgentWrapOpts {
	/** AI engine to launch. Defaults to 'claude'. */
	engine?: AgentEngineKind;
	/** Ikenga terminal id. Used to derive the per-terminal `--settings` file. */
	terminalId?: string | null;
	/** Session/conversation id to resume. Omit to start a fresh session. */
	resumeSessionId?: string | null;
	/** Initial prompt — passed as a positional arg so the agent starts an
	 *  interactive session seeded with it. */
	prompt?: string | null;
	/** Permission mode (e.g. `default` | `acceptEdits` | `plan` for Claude). A Claude
	 *  terminal's is set at each start, from the settings (`claude-asks.ts`). */
	permissionMode?: string | null;
	model?: string | null;
	/** Claude only: `--effort`. Set at each start, from the settings. */
	effort?: string | null;
	/** Target execution environment. 'native' | 'wsl' | 'bash' | 'posix' | 'powershell' | 'pwsh'. */
	shellTarget?: 'native' | 'wsl' | 'bash' | 'posix' | 'powershell' | 'pwsh';
	/** Target WSL distribution name (e.g. 'Ubuntu', 'Debian') when shellTarget === 'wsl'. */
	wslDistro?: string | null;
	/** Working directory for WSL launch. */
	cwd?: string | null;
	/** `in-process` | etc. — becomes `--teammate-mode`. (G-08) */
	teammateMode?: string | null;
	/** Claude only (WP-11): appended to Claude Code's system prompt via
	 *  `--append-system-prompt`. */
	appendSystemPrompt?: string | null;
	/** Claude only (WP-11): plugin folders loaded through the
	 *  `CLAUDE_CODE_PLUGIN_DIRS` env — see `buildAgentEnv`. */
	pluginDirs?: string[] | null;
	/** Claude only (WP-11): launch role. With no `model`, the catalog default
	 *  for the role becomes `--model` (Sonnet for chi/pane, Opus for plan). */
	role?: ModelRole | null;
	/** Claude only: it was started so that it asks first (`claude-asks.ts`). Set at each
	 *  start, and so says how the one that runs was started, whatever the setting says
	 *  now. Missing: by a version that knew no other way. */
	asks?: boolean;
	/** Claude only: chosen for this terminal, and kept when it is started again.
	 *  Missing: the person's default. */
	account?: AiAccount | null;
}

export type ClaudeWrapOpts = AgentWrapOpts;

/** POSIX single-quote escape: wrap in `'…'`, replace each `'` with `'\''`. */
function shQuote(arg: string): string {
	return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** PowerShell single-quote escape: wrap in `'…'`, double each interior `'`. */
function psQuote(arg: string): string {
	return `'${arg.replace(/'/g, `''`)}'`;
}

/**
 * `C:\Users\x\f.json` → `/mnt/c/Users/x/f.json` (WSL's default automount).
 * Non-drive paths pass through unchanged.
 *
 * Needed because the `--settings` file is written Windows-side under
 * `%LOCALAPPDATA%\app.ikenga`, but when `claude` only exists inside WSL the
 * Linux binary receives that path verbatim and fails with "Settings file not
 * found".
 */
export function toWslPath(p: string): string {
	// `\\wsl.localhost\<distro>\…` / `\\wsl$\<distro>\…` → the path inside
	// the distro (`wsl_cd` in `chi_exec.rs` does the same for a run's cwd).
	const share = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/][^\\/]+(.*)$/i.exec(p);
	if (share) {
		const inner = share[1].replace(/\\/g, '/').replace(/\/+$/, '');
		return inner === '' ? '/' : inner;
	}
	const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
	if (!m) return p;
	return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`;
}

const ASKS_NOTHING = '--dangerously-skip-permissions';

/** Whether the agent this starts runs everything without asking. The command is
 *  built from it, and what the app says about such a terminal. */
export function asksNothing({
	engine = 'claude',
	asks,
}: Pick<AgentWrapOpts, 'engine' | 'asks'>): boolean {
	return engine === 'claude' && !asks;
}

/**
 * `pathStyle: 'wsl'` rewrites host paths the shell itself generated (today just
 * `--settings`) so a Linux `claude` inside WSL can open them. User-supplied
 * args (prompt, model) are never rewritten.
 */
export function buildAgentArgs(
	opts: AgentWrapOpts,
	pathStyle: 'native' | 'wsl' = 'native'
): string[] {
	const engine = opts.engine ?? 'claude';
	switch (engine) {
		case 'antigravity': {
			const args = ['agy'];
			if (opts.resumeSessionId) args.push('--conversation', opts.resumeSessionId);
			if (opts.model) args.push('--model', opts.model);
			if (opts.prompt) args.push(opts.prompt);
			return args;
		}
		case 'codex': {
			const args = ['codex'];
			if (opts.resumeSessionId) args.push('resume', opts.resumeSessionId);
			if (opts.model) args.push('--model', opts.model);
			if (opts.prompt) args.push(opts.prompt);
			return args;
		}
		case 'gemini': {
			const args = ['gemini'];
			if (opts.model) args.push('--model', opts.model);
			if (opts.prompt) args.push(opts.prompt);
			return args;
		}
		case 'claude':
		default: {
			const args = ['claude'];
			if (asksNothing(opts)) args.push(ASKS_NOTHING);
			// Hand claude the settings document that points its hooks and
			// statusline at THIS app's iyke bridge, so the cost HUD, tool-call
			// feed, permission inbox and git ledger receive events.
			//
			// `--settings` and not `CLAUDE_CONFIG_DIR`: the CLI documents it as
			// loading *additional* settings, layered on top of user/project/local
			// rather than replacing them. So the user's real `~/.claude.json`,
			// credentials, skills, agents, commands and MCP servers are discovered
			// natively and never written to — which is exactly what the overlay
			// this replaces got wrong (ikenga#149).
			//
			// Per-terminal: the file name includes the Ikenga terminal id so hook
			// events can be attributed to the terminal they came from. The file
			// content is written by Rust at PTY-spawn time; here we only build the
			// deterministic path so `claude --settings` sees it when it execs.
			//
			// Omitted when unprimed or unwritable: better a session with no live
			// view than one wired to a port that isn't listening.
			const settingsPath = getClaudeSettingsPathSync(opts.terminalId ?? undefined);
			if (settingsPath) {
				args.push('--settings', pathStyle === 'wsl' ? wslSettings(settingsPath) : settingsPath);
			}
			if (opts.resumeSessionId) args.push('--resume', opts.resumeSessionId);
			if (opts.permissionMode) args.push('--permission-mode', opts.permissionMode);
			const model = resolveClaudeModel(opts.model, opts.role);
			if (model) args.push('--model', model);
			if (opts.effort) args.push('--effort', opts.effort);
			if (opts.teammateMode) args.push('--teammate-mode', opts.teammateMode);
			if (opts.appendSystemPrompt) args.push('--append-system-prompt', opts.appendSystemPrompt);
			// Positional, last — seeds an interactive session. `-p` would force
			// headless print mode; see AgentWrapOpts.prompt.
			if (opts.prompt) args.push(opts.prompt);
			return args;
		}
	}
}

/** The settings for a claude in WSL, as it is called there: on Windows Ikenga writes a file of its
 *  own for that beside the other (`wsl_file_name`, `iyke/hook_settings.rs`). */
function wslSettings(path: string): string {
	const own = isWindows && /[\\/]claude-hooks-[^\\/]+\.json$/.test(path) && !isRemoteWebSession();
	return toWslPath(own ? path.replace(/\.json$/, '.wsl.json') : path);
}

/** Env var Claude Code reads plugin folders from when no `--plugin-dir` flag
 *  is given. */
export const PLUGIN_DIRS_ENV = 'CLAUDE_CODE_PLUGIN_DIRS';

/**
 * Extra PTY env for an agent launch (WP-11): `CLAUDE_CODE_PLUGIN_DIRS` for a
 * Claude launch with `pluginDirs`, joined with the host's path-list separator
 * (`;` on Windows, `:` elsewhere). `undefined` when there is nothing to add,
 * so a launch without the option spawns with exactly the env it had.
 *
 * The PTY rebuilds the child env from the host's and then applies the
 * caller's `env` (`pty/mod.rs` `spawn_inner`), so this must travel in the
 * spawn's `env` — it is not inherited. A `wsl` target does not forward it:
 * `wsl.exe` passes only `WSLENV`-listed variables into the distro.
 */
export function buildAgentEnv(opts: AgentWrapOpts = {}): Record<string, string> | undefined {
	if ((opts.engine ?? 'claude') !== 'claude') return undefined;
	const dirs = (opts.pluginDirs ?? []).filter((d) => d.length > 0);
	if (dirs.length === 0) return undefined;
	return { [PLUGIN_DIRS_ENV]: dirs.join(isWindows ? ';' : ':') };
}

/** The `-d <distro>` for a configured distro. Blank and `"default"` (what
 *  the settings page stores for the unnamed default profile) mean the
 *  default distro — no flag. */
export function wslDistroArgs(distro: string | null | undefined): string[] {
	const name = distro?.trim();
	if (!name || name.toLowerCase() === 'default') return [];
	return ['-d', name];
}

/**
 * `wsl.exe [-d <distro>] [--cd <cwd>] -e bash -l -i -c <script>` — how every
 * agent launch enters WSL. The headless Chi runtime launches the same shape
 * (`chi_exec.rs`, `EngineLaunch::Wsl`).
 */
export function buildWslCmd(
	script: string,
	opts: { wslDistro?: string | null; cwd?: string | null } = {}
): string[] {
	const wslCmd = ['wsl.exe', ...wslDistroArgs(opts.wslDistro)];
	if (opts.cwd) {
		// Convert Windows path separators to forward slashes for WSL compatibility
		wslCmd.push('--cd', opts.cwd.replace(/\\/g, '/'));
	}
	// `-e` execs bash directly. Without it wsl.exe hands the command line to
	// the distro's login shell first, which expands `$__status` / `$?` to
	// empty before bash sees the script → `[: -ne: unary operator expected`.
	wslCmd.push('-e', 'bash', '-l', '-i', '-c', script);
	return wslCmd;
}

/** Detection's display suffix for a CLI found only inside WSL
 *  (`/usr/bin/claude (WSL)`, `agents.rs`). */
const WSL_DISPLAY_SUFFIX = ' (WSL)';

/**
 * The terminal command that runs a detected agent's own program with `args`,
 * from its `executable_path`. A WSL-only CLI is reported as
 * `"/usr/bin/claude (WSL)"` — a display string, not a path — so it runs
 * inside WSL, in the configured distro, the way the agent terminal launches it.
 */
export function buildEngineCmd(
	executablePath: string,
	args: readonly string[],
	opts: { wslDistro?: string | null; cwd?: string | null } = {}
): string[] {
	if (executablePath.endsWith(WSL_DISPLAY_SUFFIX)) {
		const bin = executablePath.slice(0, -WSL_DISPLAY_SUFFIX.length);
		return buildWslCmd([shQuote(bin), ...args].join(' '), opts);
	}
	return [executablePath, ...args];
}

/** `<cli> login`, or what else it is called there. */
export function buildLoginCmd(
	executablePath: string,
	wslDistro?: string | null,
	args: readonly string[] = ['login']
): string[] {
	return buildEngineCmd(executablePath, args, { wslDistro });
}

export function buildAgentWrappedCmd(opts: AgentWrapOpts = {}): string[] {
	const engine = opts.engine ?? 'claude';
	const args = buildAgentArgs(opts);
	const target = opts.shellTarget ?? (isWindows ? 'native' : 'posix');

	if (target === 'wsl') {
		const quoted = buildAgentArgs(opts, 'wsl').map(shQuote).join(' ');
		const script =
			`printf '\\033[2m$ %s\\033[0m\\n' ${shQuote(quoted)}; ` +
			`${quoted}; ` +
			`__status=$?; ` +
			`if [ $__status -ne 0 ]; then printf '\\n\\033[31m[${engine} exited %d]\\033[0m\\n' $__status; fi; ` +
			`exec "\${SHELL:-bash}" -i`;
		return buildWslCmd(script, { wslDistro: opts.wslDistro, cwd: opts.cwd });
	}

	if (target === 'bash' || target === 'posix') {
		const quoted = args.map(shQuote).join(' ');
		const script =
			`printf '\\033[2m$ %s\\033[0m\\n' ${shQuote(quoted)}; ` +
			`${quoted}; ` +
			`__status=$?; ` +
			`if [ $__status -ne 0 ]; then printf '\\n\\033[31m[${engine} exited %d]\\033[0m\\n' $__status; fi; ` +
			`exec "\${SHELL:-bash}" -i`;
		return ['/bin/bash', '-i', '-c', script];
	}

	if (isWindows || target === 'powershell' || target === 'pwsh' || target === 'native') {
		const quoted = args.map(psQuote).join(' ');
		const binName = args[0];
		const subArgs = args.slice(1).map(psQuote).join(' ');
		const psExe = target === 'pwsh' ? 'pwsh.exe' : 'powershell.exe';
		const wslScript = `${buildAgentArgs(opts, 'wsl').map(shQuote).join(' ')}; __status=$?; if [ $__status -ne 0 ]; then printf '\\n\\033[31m[${engine} exited %d]\\033[0m\\n' $__status; fi`;
		const script =
			`Write-Host ('$ ' + ${psQuote(quoted)}) -ForegroundColor DarkGray; ` +
			`if (Get-Command ${psQuote(binName)} -ErrorAction SilentlyContinue) { & ${psQuote(binName)} ${subArgs} } ` +
			`elseif (Get-Command 'wsl.exe' -ErrorAction SilentlyContinue) { wsl.exe -e bash -l -i -c ${psQuote(wslScript)} }` +
			`else { & ${psQuote(binName)} ${subArgs} }; ` +
			`$code = $LASTEXITCODE; ` +
			`if ($code -ne 0) { Write-Host ('[${engine} exited ' + $code + ']') -ForegroundColor Red }; ` +
			`if (Get-Command pwsh -ErrorAction SilentlyContinue) { pwsh -NoLogo } else { powershell -NoLogo }`;
		return [psExe, '-NoLogo', '-ExecutionPolicy', 'Bypass', '-Command', script];
	}

	const quoted = args.map(shQuote).join(' ');
	const script =
		`printf '\\033[2m$ %s\\033[0m\\n' ${shQuote(quoted)}; ` +
		`${quoted}; ` +
		`__status=$?; ` +
		`if [ $__status -ne 0 ]; then printf '\\n\\033[31m[${engine} exited %d]\\033[0m\\n' $__status; fi; ` +
		`exec "\${SHELL:-bash}" -i`;
	return ['/bin/bash', '-i', '-c', script];
}

/** Legacy alias for buildAgentWrappedCmd with engine='claude' */
export function buildClaudeWrappedCmd(opts: ClaudeWrapOpts = {}): string[] {
	return buildAgentWrappedCmd({ ...opts, engine: opts.engine ?? 'claude' });
}
