// A scripted model for the engine probe.
//
// The probe tests each engine CLI's *protocol*: does it ask before acting,
// honour a denial, stop when interrupted, pick a conversation up again? None
// of that depends on a real model, so this server stands in for one. It
// speaks the three APIs the engines call and does what the prompt says:
//
//   PROBE:text            stream a short reply
//   PROBE:shell:<cmd>     call the engine's shell tool with <cmd>
//   PROBE:read:<path>     call the engine's file-reading tool with <path>
//   PROBE:tool:<name>:<input>  call any tool; <input> is its JSON in base64
//   PROBE:free:<name>:<input>  the same for a tool that takes plain text
//   PROBE:say:<text>      reply with <text>, which is in base64
//   PROBE:look            say which pictures came with the message
//   PROBE:question        call the engine's ask-the-user tool
//   PROBE:slow            stream slowly for up to 60 s (for interrupts)
//   PROBE:recall          say whether CODEWORD is in the history it was sent
//
// After a tool result it replies `TOOL_RESULT <what the engine sent back>`,
// so a probe can see what the model would have seen.

export const CODEWORD = 'BLUEKITE';

type Json = any;

export interface ModelRequest {
	api: 'messages' | 'chat' | 'responses';
	tools: string[];
	directive: string | null;
	toolResult: string | null;
	/** Types of the pictures in the message with the directive. */
	pictures: string[];
}

type Plan =
	| { kind: 'text'; text: string }
	| { kind: 'slow' }
	| { kind: 'tool'; name: string; input: Json }
	/** A tool that takes text, not JSON (Codex: `apply_patch`, `exec`). */
	| { kind: 'free'; name: string; text: string };

const flat = (c: Json): string =>
	typeof c === 'string'
		? c
		: Array.isArray(c)
			? c
					.map((p) => flat(p?.text ?? p?.content ?? p?.output ?? p?.encrypted_content ?? ''))
					.join('\n')
			: '';

const lastDirective = (s: string): string | null => {
	const all = [...s.matchAll(/PROBE:([a-z]+(?::[^\n<"]*)?)/g)];
	return all.length ? all[all.length - 1][1].trim() : null;
};

/** Reduce one request to the last directive and any tool result after it. */
export function readRequest(api: ModelRequest['api'], body: Json): ModelRequest & { all: string } {
	const items: Json[] = api === 'responses' ? asArray(body.input) : asArray(body.messages);
	// Codex groups some tools in a namespace; list those as `namespace/name`.
	// To its newer models it sends them all in the input instead.
	const listed = items.filter((m) => m?.type === 'additional_tools').flatMap((m) => m.tools);
	const tools = [...asArray(body.tools), ...listed]
		.flatMap((t: Json) =>
			t?.type === 'namespace'
				? asArray(t.tools).map((x: Json) => `${t.name}/${x.name}`)
				: (t?.name ?? t?.function?.name ?? t?.type)
		)
		.filter(Boolean);
	let directive: string | null = null;
	let toolResult: string | null = null;
	let pictures: string[] = [];
	for (const m of items) {
		const blocks = Array.isArray(m?.content) ? m.content : [];
		const result = blocks.find((b: Json) => b?.type === 'tool_result');
		if (result) {
			toolResult = flat(result.content);
		} else if (m?.role === 'tool') {
			toolResult = flat(m.content);
		} else if (typeof m?.type === 'string' && m.type.endsWith('_call_output')) {
			toolResult =
				typeof m.output === 'string' ? m.output : flat(m.output) || JSON.stringify(m.output);
		} else if (m?.role === 'user' || m?.type === 'agent_message') {
			const d = lastDirective(flat(m.content));
			if (d) {
				directive = d;
				pictures = blocks.flatMap((b: Json) => {
					if (b?.type === 'image') return [String(b.source?.media_type)];
					const url =
						b?.type === 'image_url'
							? String(b.image_url?.url)
							: b?.type === 'input_image'
								? String(b.image_url)
								: '';
					return /^data:([^;]+)/.exec(url)?.slice(1) ?? [];
				});
				toolResult = null;
			}
		}
	}
	return { api, tools, directive, toolResult, pictures, all: JSON.stringify(items) };
}

function asArray(v: Json): Json[] {
	return Array.isArray(v) ? v : typeof v === 'string' ? [{ role: 'user', content: v }] : [];
}

/** Codex's newer models call most tools from a script they write (`exec`). */
const SCRIPT_TOOL = 'functions/exec';

/** A call by the name a script has for the tool, whichever way this model
 *  has to make it. */
function call(r: ModelRequest, name: string, input: Json): Plan {
	const known = r.tools.find((t) =>
		[t, t.replace('/', '__'), t.replace('functions/', '')].includes(name)
	);
	const direct = known?.replace('functions/', '');
	if (direct || !r.tools.includes(SCRIPT_TOOL)) {
		return typeof input === 'string'
			? { kind: 'free', name: direct ?? name, text: input }
			: { kind: 'tool', name: direct ?? name, input };
	}
	const run = `await tools.${name}(${JSON.stringify(input)})`;
	return { kind: 'free', name: 'exec', text: `const r = ${run}; text(r?.output ?? r ?? 'done');` };
}

const SHELL_TOOLS = ['Bash', 'bash', 'exec_command', 'shell_command', 'shell', 'local_shell'];
const QUESTION_TOOLS = ['AskUserQuestion', 'question', 'request_user_input'];

function plan(r: ReturnType<typeof readRequest>): Plan {
	const d = r.directive;
	// Titles and other side requests carry no tools: never act on them.
	if (!d || r.tools.length === 0) return { kind: 'text', text: 'probe side reply' };
	if (r.toolResult !== null) {
		return { kind: 'text', text: `TOOL_RESULT ${r.toolResult.replace(/\s+/g, ' ').slice(0, 200)}` };
	}
	if (d === 'slow') return { kind: 'slow' };
	if (d === 'recall') {
		return { kind: 'text', text: r.all.includes(CODEWORD) ? 'RECALL yes' : 'RECALL no' };
	}
	if (d.startsWith('say:')) return { kind: 'text', text: atob(d.slice('say:'.length)) };
	if (d === 'look') return { kind: 'text', text: `PICTURES ${r.pictures.join(',') || 'none'}` };
	if (d.startsWith('read:')) {
		const path = d.slice('read:'.length);
		// Codex reads with commands.
		if (r.tools.includes('exec_command') || r.tools.includes(SCRIPT_TOOL)) {
			return call(r, 'exec_command', { cmd: `cat '${path}'` });
		}
		return r.tools.includes('read')
			? { kind: 'tool', name: 'read', input: { filePath: path } }
			: { kind: 'tool', name: 'Read', input: { file_path: path } };
	}
	if (d.startsWith('tool:')) {
		const [, name, input] = d.split(':');
		return call(r, name, JSON.parse(atob(input)));
	}
	if (d.startsWith('free:')) {
		const [, name, text] = d.split(':');
		return call(r, name, atob(text));
	}
	if (d.startsWith('shell:')) {
		const cmd = d.slice('shell:'.length);
		const scripted = r.tools.includes(SCRIPT_TOOL);
		const name = SHELL_TOOLS.find((t) => r.tools.includes(t) || (scripted && t === 'exec_command'));
		if (!name) return { kind: 'text', text: `NO_SHELL_TOOL in ${r.tools.join(',')}` };
		const input =
			name === 'exec_command'
				? { cmd }
				: name === 'shell'
					? { command: ['bash', '-lc', cmd] }
					: { command: cmd, description: 'probe command' };
		return call(r, name, input);
	}
	if (d === 'question') {
		let name = r.tools.find((t) => QUESTION_TOOLS.includes(t.split('/').pop() ?? ''));
		// Codex has it, and leaves its models to find it.
		if (!name && r.tools.includes('tool_search')) name = 'message_user/request_user_input';
		if (!name && r.tools.includes(SCRIPT_TOOL)) name = 'message_user__request_user_input';
		if (!name) return { kind: 'text', text: `NO_QUESTION_TOOL in ${r.tools.join(',')}` };
		const options = [
			{ label: 'Red', description: 'the red one' },
			{ label: 'Green', description: 'the green one' },
		];
		const q = { question: 'Which colour?', header: 'Colour', options };
		return call(r, name, {
			questions: [
				name.endsWith('request_user_input') ? { ...q, id: 'colour' } : { ...q, multiSelect: false },
			],
		});
	}
	return { kind: 'text', text: 'Hello from the scripted model.' };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function* chunks(p: Plan): AsyncGenerator<string> {
	if (p.kind === 'slow') {
		for (let i = 0; i < 240; i++) {
			yield `tick ${i} `;
			await sleep(250);
		}
	} else if (p.kind === 'text') {
		for (const w of p.text.split(/(?<= )/)) yield w;
	}
}

let n = 0;
const id = (p: string) => `${p}_probe${++n}`;

async function* anthropic(p: Plan, model: string): AsyncGenerator<[string, Json]> {
	const usage = { input_tokens: 10, output_tokens: 5 };
	yield [
		'message_start',
		{
			type: 'message_start',
			message: {
				id: id('msg'),
				type: 'message',
				role: 'assistant',
				model,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage,
			},
		},
	];
	if (p.kind === 'tool') {
		yield [
			'content_block_start',
			{
				type: 'content_block_start',
				index: 0,
				content_block: { type: 'tool_use', id: id('toolu'), name: p.name, input: {} },
			},
		];
		yield [
			'content_block_delta',
			{
				type: 'content_block_delta',
				index: 0,
				delta: { type: 'input_json_delta', partial_json: JSON.stringify(p.input) },
			},
		];
	} else {
		yield [
			'content_block_start',
			{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
		];
		for await (const t of chunks(p))
			yield [
				'content_block_delta',
				{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } },
			];
	}
	yield ['content_block_stop', { type: 'content_block_stop', index: 0 }];
	yield [
		'message_delta',
		{
			type: 'message_delta',
			delta: { stop_reason: p.kind === 'tool' ? 'tool_use' : 'end_turn', stop_sequence: null },
			usage,
		},
	];
	yield ['message_stop', { type: 'message_stop' }];
}

async function* chat(p: Plan, model: string): AsyncGenerator<[null, Json | '[DONE]']> {
	const base = { id: id('chatcmpl'), object: 'chat.completion.chunk', created: 0, model };
	const c = (delta: Json, finish_reason: string | null = null) => ({
		...base,
		choices: [{ index: 0, delta, finish_reason }],
	});
	yield [null, c({ role: 'assistant', content: '' })];
	if (p.kind === 'tool') {
		yield [
			null,
			c({
				tool_calls: [
					{
						index: 0,
						id: id('call'),
						type: 'function',
						function: { name: p.name, arguments: JSON.stringify(p.input) },
					},
				],
			}),
		];
	} else {
		for await (const t of chunks(p)) yield [null, c({ content: t })];
	}
	yield [
		null,
		{
			...c({}, p.kind === 'tool' ? 'tool_calls' : 'stop'),
			usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
		},
	];
	yield [null, '[DONE]'];
}

async function* responses(p: Plan, model: string): AsyncGenerator<[string, Json]> {
	const rid = id('resp');
	const response = {
		id: rid,
		object: 'response',
		model,
		status: 'in_progress',
		output: [] as Json[],
	};
	yield ['response.created', { type: 'response.created', response }];
	let item: Json;
	if (p.kind === 'free') {
		item = {
			type: 'custom_tool_call',
			id: id('ctc'),
			call_id: id('call'),
			name: p.name,
			input: p.text,
			status: 'completed',
		};
		const added = { ...item, input: '', status: 'in_progress' };
		yield [
			'response.output_item.added',
			{ type: 'response.output_item.added', output_index: 0, item: added },
		];
	} else if (p.kind === 'tool') {
		const [name, namespace] = p.name.split('/').reverse();
		item = {
			type: 'function_call',
			id: id('fc'),
			call_id: id('call'),
			name,
			...(namespace && { namespace }),
			arguments: JSON.stringify(p.input),
			status: 'completed',
		};
		yield [
			'response.output_item.added',
			{
				type: 'response.output_item.added',
				output_index: 0,
				item: { ...item, arguments: '', status: 'in_progress' },
			},
		];
	} else {
		const mid = id('msg');
		let text = '';
		yield [
			'response.output_item.added',
			{
				type: 'response.output_item.added',
				output_index: 0,
				item: { type: 'message', id: mid, role: 'assistant', status: 'in_progress', content: [] },
			},
		];
		for await (const t of chunks(p)) {
			text += t;
			yield [
				'response.output_text.delta',
				{
					type: 'response.output_text.delta',
					item_id: mid,
					output_index: 0,
					content_index: 0,
					delta: t,
				},
			];
		}
		item = {
			type: 'message',
			id: mid,
			role: 'assistant',
			status: 'completed',
			content: [{ type: 'output_text', text, annotations: [] }],
		};
	}
	yield ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }];
	const usage = {
		input_tokens: 10,
		input_tokens_details: { cached_tokens: 0 },
		output_tokens: 5,
		output_tokens_details: { reasoning_tokens: 0 },
		total_tokens: 15,
	};
	yield [
		'response.completed',
		{
			type: 'response.completed',
			response: { ...response, status: 'completed', output: [item], usage },
		},
	];
}

export interface MockModel {
	url: string;
	requests: ModelRequest[];
	stop(): void;
}

/** `toolDelay`: how long it works, in ms, before it calls a tool. */
export function startMockModel(toolDelay = 0): MockModel {
	const requests: ModelRequest[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		idleTimeout: 120,
		async fetch(req) {
			const path = new URL(req.url).pathname;
			if (req.method !== 'POST') return Response.json({ data: [], models: [] });
			const body: Json = await req.json().catch(() => ({}));
			if (path.endsWith('/count_tokens')) return Response.json({ input_tokens: 10 });
			const api = path.endsWith('/messages')
				? 'messages'
				: path.endsWith('/chat/completions')
					? 'chat'
					: path.endsWith('/responses')
						? 'responses'
						: null;
			if (!api) return new Response('not found', { status: 404 });
			const r = readRequest(api, body);
			requests.push({
				api: r.api,
				tools: r.tools,
				directive: r.directive,
				toolResult: r.toolResult,
			});
			// Claude Code tries a model before switching to it, without streaming.
			if (body.model === 'no-such-model') {
				const error = { type: 'not_found_error', message: 'model: no-such-model' };
				return Response.json({ type: 'error', error }, { status: 404 });
			}
			if (api === 'messages' && !body.stream) {
				return Response.json({
					id: id('msg'),
					type: 'message',
					role: 'assistant',
					model: body.model ?? 'probe',
					content: [{ type: 'text', text: 'probe side reply' }],
					stop_reason: 'end_turn',
					stop_sequence: null,
					usage: { input_tokens: 10, output_tokens: 5 },
				});
			}
			const next = plan(r);
			if (toolDelay && (next.kind === 'tool' || next.kind === 'free')) await Bun.sleep(toolDelay);
			const gen = { messages: anthropic, chat, responses }[api](next, body.model ?? 'probe');
			const enc = new TextEncoder();
			let live = true;
			return new Response(
				new ReadableStream({
					async start(ctl) {
						try {
							for await (const [event, data] of gen as AsyncGenerator<[string | null, Json]>) {
								if (!live) return;
								const payload = data === '[DONE]' ? data : JSON.stringify(data);
								ctl.enqueue(enc.encode(`${event ? `event: ${event}\n` : ''}data: ${payload}\n\n`));
							}
							ctl.close();
						} catch {
							// The engine hung up (an interrupt); nothing to send.
						}
					},
					cancel() {
						live = false;
					},
				}),
				{ headers: { 'content-type': 'text/event-stream' } }
			);
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
}
