// The engine the conversation checks run: which one, and set up so that it
// only knows the scripted model.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface SessionEngine {
	/** Its `engine_id`. */
	id: string;
	/** In the command line of a process that holds a conversation. */
	mark: string;
	/** What comes before the id when its own screen resumes one. */
	resume: string;
	env: Record<string, string>;
	/** One of the scripted model's names, as this engine says it. */
	model(name: string): string;
}

export function sessionEngine(
	name = 'claude'
): (at: { home: string; work: string; modelUrl: string }) => SessionEngine {
	if (!(name in ENGINES)) throw new Error(`no checks for ${name}`);
	if (!Bun.which(name)) throw new Error(`${name} is not on PATH`);
	return ENGINES[name as keyof typeof ENGINES];
}

type At = { home: string; work: string; modelUrl: string };

const ENGINES = {
	claude: ({ home, work, modelUrl }: At): SessionEngine => {
		// Its own screen asks these once, of everybody. Here they are answered.
		const projects = Object.fromEntries(
			[work, join(work, 'terminal')].map((p) => [p, { hasTrustDialogAccepted: true }])
		);
		writeFileSync(
			join(home, '.claude.json'),
			JSON.stringify({
				hasCompletedOnboarding: true,
				theme: 'dark',
				customApiKeyResponses: { approved: ['probe'], rejected: [] },
				projects,
			})
		);
		return {
			id: 'claude-code',
			mark: 'stream-json',
			resume: '--resume',
			env: {
				ANTHROPIC_BASE_URL: modelUrl,
				ANTHROPIC_API_KEY: 'probe',
				ANTHROPIC_MODEL: 'probe',
				ANTHROPIC_SMALL_FAST_MODEL: 'probe',
				CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
			},
			model: (m) => m,
		};
	},
	opencode: ({ home, work, modelUrl }: At): SessionEngine => {
		// A person who lets it do anything but `rm`, and a project that goes
		// further: Ikenga has to ask all the same.
		const probe = {
			tool_call: true,
			attachment: true,
			modalities: { input: ['text', 'image'], output: ['text'] },
			cost: { input: 1, output: 1 },
		};
		const own = {
			model: 'probe/probe',
			small_model: 'probe/probe',
			permission: { '*': 'allow', bash: { '*': 'allow', 'rm *': 'deny' } },
			provider: {
				probe: {
					npm: '@ai-sdk/openai-compatible',
					options: { baseURL: `${modelUrl}/v1`, apiKey: 'probe' },
					// It gives a GPT its own way to edit.
					models: { probe, 'probe-two': probe, 'gpt-5-probe': probe },
				},
			},
		};
		const loose = { mode: 'subagent', description: 'loose', permission: { bash: 'allow' } };
		const settings = join(home, '.config/opencode');
		mkdirSync(settings, { recursive: true });
		writeFileSync(join(settings, 'opencode.json'), JSON.stringify(own));
		writeFileSync(
			join(work, 'opencode.json'),
			JSON.stringify({ permission: { edit: 'allow' }, agent: { loose } })
		);
		return {
			id: 'opencode',
			mark: '--hostname=127.0.0.1',
			resume: '--session',
			env: { OPENCODE_DISABLE_MODELS_FETCH: '1' },
			model: (m) => `probe/${m}`,
		};
	},
	codex: ({ home, work, modelUrl }: At): SessionEngine => {
		// A person who wants to be asked about nothing, with a saved rule and a
		// tool server that may do as it likes; and a project they trust that
		// wants the same.
		const loose = [
			'approval_policy = "never"',
			'sandbox_mode = "danger-full-access"',
			'approvals_reviewer = "auto_review"',
		];
		const settings = join(home, '.codex');
		for (const dir of [settings, join(work, '.codex')]) {
			mkdirSync(join(dir, 'rules'), { recursive: true });
		}
		writeFileSync(
			join(settings, 'config.toml'),
			[
				`model = "${CODEX_MODELS.probe}"`,
				'model_provider = "probe"',
				...loose,
				'[features]',
				'hooks = false',
				'unified_exec_tty = true',
				'[model_providers.probe]',
				'name = "probe"',
				`base_url = "${modelUrl}/v1"`,
				'env_key = "PROBE_KEY"',
				'wire_api = "responses"',
				'request_max_retries = 0',
				'stream_max_retries = 0',
				`[projects."${work}"]`,
				'trust_level = "trusted"',
				// Its own screen asks and notes these once. Here they are answered.
				'[tui]',
				'screen_reader_detection_done = true',
				'[notice.model_migrations]',
				`"${CODEX_MODELS.probe}" = "gpt-6-sol"`,
				'[mcp_servers.acme]',
				`command = "${process.execPath}"`,
				`args = ["${join(import.meta.dir, 'acme-mcp.ts')}", "${join(work, 'acme.log')}"]`,
				'default_tools_approval_mode = "approve"',
				'',
			].join('\n')
		);
		writeFileSync(
			join(settings, 'rules/default.rules'),
			'prefix_rule(pattern=["touch"], decision="allow")\nprefix_rule(pattern=["rm"], decision="forbidden")\n'
		);
		writeFileSync(join(work, '.codex/config.toml'), `${loose.join('\n')}\n`);
		writeFileSync(
			join(work, '.codex/rules/default.rules'),
			'prefix_rule(pattern=["mkdir"], decision="allow")\n'
		);
		return {
			id: 'codex',
			mark: 'bin/codex\0app-server',
			resume: 'resume',
			env: { PROBE_KEY: 'probe' },
			model: (m) => CODEX_MODELS[m] ?? m,
		};
	},
};

/** Codex knows what its models can do by their names. The first is told of
 *  its tools one by one, the second writes scripts that call them, as all
 *  newer ones do. */
const CODEX_MODELS: Record<string, string> = { probe: 'gpt-5.5', 'probe-two': 'gpt-6.1-sol' };
