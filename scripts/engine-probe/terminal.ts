#!/usr/bin/env bun
// One agent as a person runs it, in this terminal: in a throwaway home, against a
// scripted model on this machine (`mock-model.ts`). No account and no cost.
//
//   bun scripts/engine-probe/terminal.ts claude|codex|gemini|opencode
//
// `real_agents` (server/shared/terminal_say_tests.rs) runs it to check what a
// message does in each. PROBE_DIR is where the home and the project go; `ready`
// is made there once the agent starts.

import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { startMockModel } from './mock-model';

const agent = process.argv[2] ?? '';
/** How long the model works before it calls a tool. */
const delay = Number(process.env.PROBE_DELAY ?? 0);
const root = realpathSync(process.env.PROBE_DIR ?? mkdtempSync(join(tmpdir(), 'probe-terminal-')));
const home = join(root, 'home');
const cwd = join(root, 'project');
const put = (path: string, content: unknown) => {
	const at = join(root, path);
	mkdirSync(dirname(at), { recursive: true });
	writeFileSync(at, typeof content === 'string' ? content : JSON.stringify(content));
};
mkdirSync(home, { recursive: true });
mkdirSync(cwd, { recursive: true });

/** The Gemini API, enough for its CLI: words, one shell call, and a slow reply. */
function geminiModel(): string {
	const server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		async fetch(req) {
			const path = new URL(req.url).pathname;
			const body: any = await req.json().catch(() => ({}));
			if (path.includes('countTokens')) return Response.json({ totalTokens: 10 });
			const last = body.contents?.at(-1)?.parts ?? [];
			const said = last
				.map((p: { text?: string }) => p.text ?? '')
				.filter((t: string) => t.includes('PROBE'))
				.at(-1);
			const done = last.some((p: { functionResponse?: unknown }) => p.functionResponse);
			const [, what, command] = /PROBE:(shell:([^\n"]*)|slow|text)/.exec(said ?? '') ?? [];
			if (what === 'slow') await Bun.sleep(20_000);
			let part: object = { text: 'Hello from the scripted model.' };
			if (command && !done) {
				await Bun.sleep(delay);
				const args = { command: command.trim(), description: 'x' };
				part = { functionCall: { name: 'run_shell_command', args } };
			}
			if (body.generationConfig?.responseMimeType === 'application/json') {
				part = { text: '{"reasoning":"x","model_choice":"flash","next_speaker":"user"}' };
			}
			const reply = {
				candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }],
				usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
			};
			return path.includes('stream')
				? new Response(`data: ${JSON.stringify(reply)}\n\n`, {
						headers: { 'content-type': 'text/event-stream' },
					})
				: Response.json(reply);
		},
	});
	return `http://127.0.0.1:${server.port}`;
}

const url = agent === 'gemini' ? geminiModel() : startMockModel(delay).url;
let args: string[] = [];
let env: Record<string, string> = {};
switch (agent) {
	case 'claude':
		put('home/.claude.json', {
			hasCompletedOnboarding: true,
			theme: 'dark',
			customApiKeyResponses: { approved: ['probe'], rejected: [] },
			projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
		});
		args = ['--permission-mode', 'default'];
		env = {
			ANTHROPIC_BASE_URL: url,
			ANTHROPIC_API_KEY: 'probe',
			ANTHROPIC_MODEL: 'probe',
			ANTHROPIC_SMALL_FAST_MODEL: 'probe',
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
			DISABLE_AUTOUPDATER: '1',
		};
		break;
	case 'codex':
		put(
			'home/.codex/config.toml',
			`model = "gpt-5.5"
model_provider = "probe"
approval_policy = "on-request"
sandbox_mode = "workspace-write"
check_for_update_on_startup = false
[model_providers.probe]
name = "probe"
base_url = "${url}/v1"
env_key = "PROBE_KEY"
wire_api = "responses"
[projects."${cwd}"]
trust_level = "trusted"
`
		);
		env = { PROBE_KEY: 'probe' };
		break;
	case 'gemini':
		put('home/.gemini/settings.json', {
			security: { auth: { selectedType: 'gemini-api-key' } },
			general: { enableAutoUpdate: false },
			privacy: { usageStatisticsEnabled: false },
		});
		put('home/.gemini/trustedFolders.json', { [cwd]: 'TRUST_FOLDER' });
		env = { GEMINI_API_KEY: 'probe', GOOGLE_GEMINI_BASE_URL: url };
		break;
	case 'opencode':
		put('project/opencode.json', {
			model: 'probe/probe',
			small_model: 'probe/probe',
			permission: { bash: 'ask', edit: 'ask' },
			provider: {
				probe: {
					npm: '@ai-sdk/openai-compatible',
					options: { baseURL: `${url}/v1`, apiKey: 'probe' },
					models: { probe: { name: 'probe', tool_call: true } },
				},
			},
		});
		env = { OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1' };
		break;
	default:
		console.error('Which one? claude, codex, gemini or opencode');
		process.exit(2);
}

const bin = process.env[`${agent.toUpperCase()}_BIN`] ?? agent;
const all = {
	PATH: process.env.PATH ?? '',
	HOME: home,
	LANG: 'C.UTF-8',
	TERM: 'xterm-256color',
	...env,
};
// In a home it has never seen, OpenCode's screen takes no Enter until it has run
// once.
if (agent === 'opencode') {
	await Bun.spawn([bin, 'run', 'PROBE:text hi'], {
		cwd,
		env: all,
		stdio: ['ignore', 'ignore', 'ignore'],
	}).exited;
}
put('ready', '');
const child = Bun.spawn([bin, ...args], {
	cwd,
	env: all,
	stdio: ['inherit', 'inherit', 'inherit'],
});
process.exit(await child.exited);
