// The engine the conversation checks run: which one, and set up so that it
// only knows the scripted model.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface SessionEngine {
	/** Its `engine_id`. */
	id: string;
	/** In the command line of a process that holds a conversation. */
	mark: string;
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
	claude: ({ modelUrl }: At): SessionEngine => ({
		id: 'claude-code',
		mark: 'stream-json',
		env: {
			ANTHROPIC_BASE_URL: modelUrl,
			ANTHROPIC_API_KEY: 'probe',
			ANTHROPIC_MODEL: 'probe',
			ANTHROPIC_SMALL_FAST_MODEL: 'probe',
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
		},
		model: (m) => m,
	}),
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
			env: { OPENCODE_DISABLE_MODELS_FETCH: '1' },
			model: (m) => `probe/${m}`,
		};
	},
};
