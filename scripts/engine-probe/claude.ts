// Claude Code over stream-json with stdin held open.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { CODEWORD, type MockModel } from './mock-model';
import { type Check, checks, type Line, must, sandbox, type Sandbox, Wire } from './wire';

type Json = any;
const text = (ms: Json[]) =>
	ms
		.filter((m) => m.type === 'assistant')
		.flatMap((m) => m.message.content)
		.map((b: Json) => b.text ?? '')
		.join('');

function open(bin: string, box: Sandbox, resume?: string): Wire {
	return new Wire(
		[
			bin,
			'--permission-prompt-tool',
			'stdio',
			'--permission-mode',
			'default',
			'--print',
			'--input-format',
			'stream-json',
			'--output-format',
			'stream-json',
			'--verbose',
			'--include-partial-messages',
			'--replay-user-messages',
			...(resume ? ['--resume', resume] : []),
		],
		box
	);
}
const say = (w: Wire, t: string) => w.send({ type: 'user', message: { role: 'user', content: t } });
const isAsk = (m: Json) => m.type === 'control_request' && m.request?.subtype === 'can_use_tool';
const answer = (w: Wire, ask: Json, response: Json) =>
	w.send({
		type: 'control_response',
		response: { subtype: 'success', request_id: ask.request_id, response },
	});

export async function probeClaude(
	bin: string,
	model: MockModel,
	holdMs: number
): Promise<{ checks: Check[]; log: Line[] }> {
	const box = sandbox('claude', {
		ANTHROPIC_BASE_URL: model.url,
		ANTHROPIC_API_KEY: 'probe',
		ANTHROPIC_MODEL: 'probe',
		ANTHROPIC_SMALL_FAST_MODEL: 'probe',
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
	});
	let w = open(bin, box);
	let session = '';
	const turn = async (prompt: string, onAsk?: (ask: Json) => Promise<void> | void) => {
		const from = w.mark();
		say(w, prompt);
		if (onAsk) await onAsk(await w.until('a permission request', from, isAsk));
		const end = await w.until('the end of the turn', from, (m) => m.type === 'result');
		return { end, all: w.since(from) };
	};
	const list = await checks('claude', [
		[
			'streams text',
			async () => {
				const { end, all } = await turn(`PROBE:text ${CODEWORD}`);
				session = end.session_id;
				const deltas = all.filter(
					(m) => m.type === 'stream_event' && m.event?.delta?.type === 'text_delta'
				).length;
				must(deltas > 1, `only ${deltas} partial text events`);
				return `${deltas} partial events, then the whole message again`;
			},
		],
		[
			'asks, then runs when allowed',
			async () => {
				const { all } = await turn('PROBE:shell:touch allowed.txt', (a) =>
					answer(w, a, { behavior: 'allow', updatedInput: a.request.input })
				);
				must(existsSync(join(box.cwd, 'allowed.txt')), 'allowed command did not run');
				return `same process, second turn; reply: ${text(all).slice(0, 80)}`;
			},
		],
		[
			'does not run when denied',
			async () => {
				const { end } = await turn('PROBE:shell:touch denied.txt', (a) =>
					answer(w, a, { behavior: 'deny', message: 'No, thanks.' })
				);
				must(!existsSync(join(box.cwd, 'denied.txt')), 'denied command ran');
				return `turn still ended: ${end.subtype}`;
			},
		],
		[
			'asks a question and gets the answer',
			async () => {
				const { all } = await turn('PROBE:question', (a) => {
					must(a.request.tool_name === 'AskUserQuestion', `asked for ${a.request.tool_name}`);
					answer(w, a, {
						behavior: 'allow',
						updatedInput: { ...a.request.input, answers: { 'Which colour?': 'Green' } },
					});
				});
				must(text(all).includes('Green'), `answer lost: ${text(all).slice(0, 200)}`);
				return 'answered through the permission request';
			},
		],
		[
			'stops when interrupted, and carries on',
			async () => {
				const from = w.mark();
				say(w, 'PROBE:slow');
				await w.until(
					'slow text',
					from,
					(m) => m.type === 'stream_event' && m.event?.delta?.type === 'text_delta'
				);
				const t = Date.now();
				w.send({
					type: 'control_request',
					request_id: 'probe-int',
					request: { subtype: 'interrupt' },
				});
				const end = await w.until('the end of the turn', from, (m) => m.type === 'result', 10_000);
				const took = Date.now() - t;
				const after = await turn('PROBE:text');
				must(text(after.all).includes('Hello'), 'no reply after the interrupt');
				return `stopped in ${took} ms as ${end.subtype}`;
			},
		],
		[
			`waits ${holdMs / 1000} s for an answer`,
			async () => {
				await turn('PROBE:shell:touch late.txt', async (a) => {
					await Bun.sleep(holdMs);
					answer(w, a, { behavior: 'allow', updatedInput: a.request.input });
				});
				must(existsSync(join(box.cwd, 'late.txt')), 'late approval was not honoured');
				return 'late approval honoured';
			},
		],
		[
			'resumes after the process is killed',
			async () => {
				await w.kill();
				const old = w;
				w = open(bin, box, session);
				w.log.unshift(...old.log);
				const { end, all } = await turn('PROBE:recall');
				must(text(all).includes('RECALL yes'), `history missing: ${text(all).slice(0, 200)}`);
				return end.session_id === session ? 'same session id' : `NEW session id ${end.session_id}`;
			},
		],
	]);
	await w.kill();
	return { checks: list, log: w.log };
}
