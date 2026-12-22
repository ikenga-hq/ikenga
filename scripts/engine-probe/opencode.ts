// OpenCode over the Agent Client Protocol (`opencode acp`).

import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CODEWORD, type MockModel } from './mock-model';
import { type Check, checks, type Line, must, Rpc, sandbox, type Sandbox, Wire } from './wire';

type Json = any;
const isAsk = (m: Json) => m.method === 'session/request_permission';
const chunks = (ms: Json[]) =>
	ms
		.filter(
			(m) =>
				m.method === 'session/update' && m.params.update.sessionUpdate === 'agent_message_chunk'
		)
		.map((m) => m.params.update.content.text);
const pick = (ask: Json, kind: string) => {
	const o = ask.params.options.find((x: Json) => x.kind === kind);
	must(o, `no ${kind} option in ${JSON.stringify(ask.params.options)}`);
	return { outcome: { outcome: 'selected', optionId: o.optionId } };
};

async function open(bin: string, box: Sandbox): Promise<{ rpc: Rpc; caps: Json }> {
	const rpc = new Rpc(new Wire([bin, 'acp'], box));
	const init = await rpc.call('initialize', {
		protocolVersion: 1,
		clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		clientInfo: { name: 'ikenga-probe', version: '0' },
	});
	return { rpc, caps: init.agentCapabilities };
}

export async function probeOpencode(
	bin: string,
	model: MockModel,
	holdMs: number
): Promise<{ checks: Check[]; log: Line[] }> {
	const box = sandbox('opencode', {
		OPENCODE_DISABLE_AUTOUPDATE: '1',
		OPENCODE_DISABLE_MODELS_FETCH: '1',
	});
	writeFileSync(
		join(box.cwd, 'opencode.json'),
		JSON.stringify({
			model: 'probe/probe',
			small_model: 'probe/probe',
			permission: { bash: 'ask', edit: 'ask' },
			provider: {
				probe: {
					npm: '@ai-sdk/openai-compatible',
					options: { baseURL: `${model.url}/v1`, apiKey: 'probe' },
					models: { probe: { name: 'probe', tool_call: true } },
				},
			},
		})
	);
	let { rpc, caps } = await open(bin, box);
	let sessionId = '';
	const turn = async (prompt: string, onAsk?: (ask: Json) => Promise<void> | void) => {
		const from = rpc.wire.mark();
		const id = rpc.start('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] });
		if (onAsk) await onAsk(await rpc.wire.until('a permission request', from, isAsk));
		const end = await rpc.wait(id, from);
		return { end, all: rpc.wire.since(from) };
	};
	const list = await checks('opencode-acp', [
		[
			'streams text',
			async () => {
				sessionId = (await rpc.call('session/new', { cwd: box.cwd, mcpServers: [] })).sessionId;
				const { end, all } = await turn(`PROBE:text ${CODEWORD}`);
				must(chunks(all).join('').includes('Hello'), `got: ${chunks(all).join('')}`);
				return `${chunks(all).length} chunks, stop reason ${end.stopReason}`;
			},
		],
		[
			'asks, then runs when allowed',
			async () => {
				let kinds = '';
				await turn('PROBE:shell:touch allowed.txt', (a) => {
					kinds = a.params.options.map((o: Json) => o.kind).join(', ');
					rpc.reply(a.id, pick(a, 'allow_once'));
				});
				must(existsSync(join(box.cwd, 'allowed.txt')), 'allowed command did not run');
				return `offers ${kinds}`;
			},
		],
		[
			'does not run when denied',
			async () => {
				const { end } = await turn('PROBE:shell:touch denied.txt', (a) =>
					rpc.reply(a.id, pick(a, 'reject_once'))
				);
				must(!existsSync(join(box.cwd, 'denied.txt')), 'denied command ran');
				return `turn ended: ${end.stopReason}`;
			},
		],
		[
			'has no question tool here (expected)',
			async () => {
				// OPENCODE_ENABLE_QUESTION_TOOL=1 does turn it on, but 1.19.6 then
				// waits for ever: ACP never tells the client. If this check fails,
				// OpenCode has changed and the driver can be revisited.
				const { all } = await turn('PROBE:question');
				must(
					chunks(all).join('').includes('NO_QUESTION_TOOL'),
					'the question tool is offered over ACP now'
				);
				return 'the model can only ask in plain text';
			},
		],
		[
			'stops when interrupted, and carries on',
			async () => {
				const from = rpc.wire.mark();
				const id = rpc.start('session/prompt', {
					sessionId,
					prompt: [{ type: 'text', text: 'PROBE:slow' }],
				});
				await rpc.wire.until('slow text', from, (m) => chunks([m]).length > 0);
				const t = Date.now();
				rpc.notify('session/cancel', { sessionId });
				const end = await rpc.wait(id, from, 10_000);
				const took = Date.now() - t;
				const after = await turn('PROBE:text');
				must(chunks(after.all).join('').includes('Hello'), 'no reply after the interrupt');
				return `stopped in ${took} ms as ${end.stopReason}`;
			},
		],
		[
			`waits ${holdMs / 1000} s for an answer`,
			async () => {
				await turn('PROBE:shell:touch late.txt', async (a) => {
					await Bun.sleep(holdMs);
					rpc.reply(a.id, pick(a, 'allow_once'));
				});
				must(existsSync(join(box.cwd, 'late.txt')), 'late approval was not honoured');
				return 'late approval honoured';
			},
		],
		[
			'resumes after the process is killed',
			async () => {
				await rpc.wire.kill();
				const old = rpc.wire.log;
				({ rpc, caps } = await open(bin, box));
				rpc.wire.log.unshift(...old);
				const listed = (await rpc.call('session/list', { cwd: box.cwd })).sessions.map(
					(s: Json) => s.sessionId
				);
				must(listed.includes(sessionId), 'session/list does not show it');
				const from = rpc.wire.mark();
				await rpc.call('session/load', { sessionId, cwd: box.cwd, mcpServers: [] });
				await Bun.sleep(500);
				const replayed = rpc.wire.since(from).filter((m) => m.method === 'session/update').length;
				const { all } = await turn('PROBE:recall');
				must(
					chunks(all).join('').includes('RECALL yes'),
					`history missing: ${chunks(all).join('').slice(0, 200)}`
				);
				return `load replayed ${replayed} updates; capabilities ${Object.keys(caps.sessionCapabilities ?? {}).join(', ')}`;
			},
		],
	]);
	await rpc.wire.kill();
	return { checks: list, log: rpc.wire.log };
}
