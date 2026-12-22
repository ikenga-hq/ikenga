// Codex over `codex app-server` (JSON-RPC without the version field).

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CODEWORD, type MockModel } from './mock-model';
import { type Check, checks, type Line, must, Rpc, sandbox, type Sandbox, Wire } from './wire';

type Json = any;
const isAsk = (m: Json) => m.method === 'item/commandExecution/requestApproval';
const said = (ms: Json[]) =>
	ms.filter((m) => m.method === 'item/agentMessage/delta').map((m) => m.params.delta);

async function open(bin: string, box: Sandbox): Promise<Rpc> {
	const rpc = new Rpc(new Wire([bin, 'app-server'], box), {});
	await rpc.call('initialize', {
		clientInfo: { name: 'ikenga-probe', title: 'Ikenga probe', version: '0' },
		capabilities: { experimentalApi: true },
	});
	rpc.notify('initialized', {});
	return rpc;
}

export async function probeCodex(
	bin: string,
	model: MockModel,
	holdMs: number
): Promise<{ checks: Check[]; log: Line[] }> {
	const box = sandbox('codex', { PROBE_KEY: 'probe' });
	mkdirSync(join(box.home, '.codex'));
	writeFileSync(
		join(box.home, '.codex', 'config.toml'),
		[
			'model = "probe"',
			'model_provider = "probe"',
			'[model_providers.probe]',
			'name = "probe"',
			`base_url = "${model.url}/v1"`,
			'env_key = "PROBE_KEY"',
			'wire_api = "responses"',
			// 0.179.0 calls this "under development" and leaves it off. Without it the
			// question tool answers "unavailable in Default mode" by itself.
			'[features]',
			'default_mode_request_user_input = true',
			'',
		].join('\n')
	);
	let rpc = await open(bin, box);
	let threadId = '';
	const opts = { cwd: box.cwd, approvalPolicy: 'untrusted', sandbox: 'danger-full-access' };
	const begin = async (prompt: string) => {
		const from = rpc.wire.mark();
		const { turn } = await rpc.call('turn/start', {
			threadId,
			input: [{ type: 'text', text: prompt }],
		});
		return { from, turnId: turn.id as string };
	};
	const finish = (from: number, ms?: number) =>
		rpc.wire.until('turn/completed', from, (m) => m.method === 'turn/completed', ms);
	const turn = async (prompt: string, onAsk?: (ask: Json) => Promise<void> | void) => {
		const { from } = await begin(prompt);
		if (onAsk) await onAsk(await rpc.wire.until('an approval request', from, isAsk));
		const end = await finish(from);
		return { end: end.params.turn, all: rpc.wire.since(from) };
	};
	const list = await checks('codex', [
		[
			'streams text',
			async () => {
				threadId = (await rpc.call('thread/start', opts)).thread.id;
				const { end, all } = await turn(`PROBE:text ${CODEWORD}`);
				must(
					said(all).join('').includes('Hello'),
					`got: ${said(all).join('')}; ${JSON.stringify(end.error)}`
				);
				return `${said(all).length} deltas, ${end.status}`;
			},
		],
		[
			'asks, then runs when allowed',
			async () => {
				const { all } = await turn('PROBE:shell:touch allowed.txt', (a) =>
					rpc.reply(a.id, { decision: 'accept' })
				);
				must(
					existsSync(join(box.cwd, 'allowed.txt')),
					`allowed command did not run: ${said(all).join('').slice(0, 200)}`
				);
				return 'accept honoured';
			},
		],
		[
			'does not run when denied',
			async () => {
				const { end } = await turn('PROBE:shell:touch denied.txt', (a) =>
					rpc.reply(a.id, { decision: 'decline' })
				);
				must(!existsSync(join(box.cwd, 'denied.txt')), 'denied command ran');
				return `turn ended: ${end.status}`;
			},
		],
		[
			'asks a question and gets the answer',
			async () => {
				const { from } = await begin('PROBE:question');
				const ask = await rpc.wire.until(
					'a question or the end',
					from,
					(m) => m.method === 'item/tool/requestUserInput' || m.method === 'turn/completed'
				);
				must(
					ask.method !== 'turn/completed',
					`no question reached the client; model saw: ${said(rpc.wire.since(from)).join('').slice(0, 240)}`
				);
				rpc.reply(ask.id, { answers: { colour: { answers: ['Green'] } } });
				await finish(from);
				const reply = said(rpc.wire.since(from)).join('');
				must(reply.includes('Green'), `answer lost: ${reply.slice(0, 200)}`);
				return 'answered through item/tool/requestUserInput';
			},
		],
		[
			'stops when interrupted, and carries on',
			async () => {
				const { from, turnId } = await begin('PROBE:slow');
				await rpc.wire.until('slow text', from, (m) => said([m]).length > 0);
				const t = Date.now();
				await rpc.call('turn/interrupt', { threadId, turnId });
				const end = await finish(from, 10_000);
				const took = Date.now() - t;
				const after = await turn('PROBE:text');
				must(said(after.all).join('').includes('Hello'), 'no reply after the interrupt');
				return `stopped in ${took} ms as ${end.params.turn.status}`;
			},
		],
		[
			`waits ${holdMs / 1000} s for an answer`,
			async () => {
				await turn('PROBE:shell:touch late.txt', async (a) => {
					await Bun.sleep(holdMs);
					rpc.reply(a.id, { decision: 'accept' });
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
				rpc = await open(bin, box);
				rpc.wire.log.unshift(...old);
				const resumed = await rpc.call('thread/resume', { threadId, ...opts });
				const { all } = await turn('PROBE:recall');
				must(
					said(all).join('').includes('RECALL yes'),
					`history missing: ${said(all).join('').slice(0, 200)}`
				);
				return `same thread, ${resumed.thread.turns?.length ?? 0} earlier turns returned`;
			},
		],
	]);
	await rpc.wire.kill();
	return { checks: list, log: rpc.wire.log };
}
