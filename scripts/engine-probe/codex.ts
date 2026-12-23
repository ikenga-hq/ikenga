// Codex over `codex app-server` (JSON-RPC without the version field), set up
// as `session_host/codex.rs` does it: with the hook in front of every tool.

import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { CODEWORD, type MockModel } from './mock-model';
import { type Check, checks, type Line, must, Rpc, sandbox, type Sandbox, Wire } from './wire';

type Json = any;
/** Told of its tools one by one; and one that writes scripts that call them,
 *  as all newer models do. Codex goes by the name. */
const DIRECT = 'gpt-5.5';
const SCRIPTED = 'gpt-6.1-sol';
const PIXEL =
	'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const GATE = join(import.meta.dir, '../../src-tauri/src/server/shared/session_host/codex/gate.sh');
const HOOK = `{type="command",command='exec /bin/sh "$IKENGA_GATE/gate.sh"',timeout=604800,onFailure="block"}`;

const isAsk = (m: Json) => /^item\/(commandExecution|fileChange)\/requestApproval$/.test(m.method);
const said = (ms: Json[]) =>
	ms.filter((m) => m.method === 'item/agentMessage/delta').map((m) => m.params.delta);
const tool = (name: string, input: Json) => `PROBE:tool:${name}:${btoa(JSON.stringify(input))}`;
const free = (name: string, text: string) => `PROBE:free:${name}:${btoa(text)}`;

async function open(bin: string, box: Sandbox, trusted?: [string, string]): Promise<Rpc> {
	const state = trusted ? `,state={"${trusted[0]}"={trusted_hash="${trusted[1]}"}}` : '';
	const settings = [
		`hooks={PreToolUse=[{hooks=[${HOOK}]}]${state}}`,
		'features.hooks=true',
		'features.unified_exec_tty=false',
		'features.goals=false',
		// 0.179.0 calls this "under development" and leaves it off. Without it the
		// question tool answers "unavailable in Default mode" by itself.
		'features.default_mode_request_user_input=true',
	];
	const args = settings.flatMap((s) => ['-c', s]);
	const rpc = new Rpc(new Wire([bin, 'app-server', ...args], box), {});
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
	const gate = join(box.root, 'gate');
	mkdirSync(gate, { mode: 0o700 });
	copyFileSync(GATE, join(gate, 'gate.sh'));
	box.env.IKENGA_GATE = gate;
	mkdirSync(join(box.home, '.codex/rules'), { recursive: true });
	const config = join(box.home, '.codex/config.toml');
	writeFileSync(
		config,
		[
			`model = "${DIRECT}"`,
			'model_provider = "probe"',
			'[model_providers.probe]',
			'name = "probe"',
			`base_url = "${model.url}/v1"`,
			'env_key = "PROBE_KEY"',
			'wire_api = "responses"',
			'',
		].join('\n')
	);
	const settings = readFileSync(config, 'utf8');
	writeFileSync(
		join(box.home, '.codex/rules/default.rules'),
		'prefix_rule(pattern=["touch"], decision="allow")\n'
	);

	// Codex runs the hook only once it is told the hook's hash.
	let rpc = await open(bin, box);
	const { data } = await rpc.call('hooks/list', { cwds: [box.cwd] });
	const hook = data[0].hooks.find((h: Json) => h.source === 'sessionFlags');
	await rpc.wire.kill();
	const trusted: [string, string] = [hook.key, hook.currentHash];
	rpc = await open(bin, box, trusted);

	/** What to say at the gate; nothing is let past while this is unset. */
	let answer = async (_call: Json): Promise<string> => 'allow';
	const calls: Json[] = [];
	const watching = setInterval(() => {
		for (const name of readdirSync(gate).filter((n) => n.endsWith('.ask'))) {
			const path = join(gate, name);
			const msg = JSON.parse(readFileSync(path, 'utf8'));
			rmSync(path);
			calls.push(msg);
			// Recorded where it came, between what Codex said.
			rpc.wire.log.push({ dir: 'gate', msg });
			const reply = path.replace(/ask$/, 'answer');
			void answer(msg).then((text) => {
				writeFileSync(`${reply}.new`, text);
				renameSync(`${reply}.new`, reply);
			});
		}
	}, 20);

	let threadId = '';
	let using = DIRECT;
	const opts = {
		cwd: box.cwd,
		approvalPolicy: 'untrusted',
		approvalsReviewer: 'user',
		// More than this, and Codex writes that it trusts the project.
		sandbox: 'read-only',
	};
	const begin = async (prompt: string, more: Json[] = []) => {
		const from = rpc.wire.mark();
		const { turn } = await rpc.call('turn/start', {
			threadId,
			input: [{ type: 'text', text: prompt }, ...more],
			approvalPolicy: 'untrusted',
			approvalsReviewer: 'user',
			sandboxPolicy: { type: 'dangerFullAccess' },
			model: using,
		});
		return { from, turnId: turn.id as string };
	};
	const finish = (from: number, ms?: number, thread = threadId) => {
		const over = (m: Json) => m.method === 'turn/completed' && m.params.threadId === thread;
		return rpc.wire.until('turn/completed', from, over, ms);
	};
	const turn = async (
		prompt: string,
		onAsk?: (ask: Json) => Promise<void> | void,
		more: Json[] = []
	) => {
		const { from } = await begin(prompt, more);
		if (onAsk) await onAsk(await rpc.wire.until('an approval request', from, isAsk));
		const end = await finish(from);
		return { end: end.params.turn, all: rpc.wire.since(from) };
	};
	const made = (name: string) => existsSync(join(box.cwd, name));
	const accept = (a: Json) => rpc.reply(a.id, { decision: 'accept' });
	const items = (all: Json[], type: string) =>
		all.filter((m) => m.method === 'item/completed' && m.params.item.type === type);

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
				const { all } = await turn('PROBE:shell:mkdir allowed', accept);
				must(made('allowed'), `allowed command did not run: ${said(all).join('').slice(0, 200)}`);
				return 'accept honoured';
			},
		],
		[
			'does not run when denied',
			async () => {
				const { end } = await turn('PROBE:shell:mkdir denied', (a) =>
					rpc.reply(a.id, { decision: 'decline' })
				);
				must(!made('denied'), 'denied command ran');
				return `turn ended: ${end.status}`;
			},
		],
		[
			'a hook comes before the person’s saved rules, and can refuse',
			async () => {
				const rule = await turn('PROBE:shell:touch by-rule.txt');
				must(made('by-rule.txt') && !rule.all.some(isAsk), 'the rule did not allow it');
				answer = async () => 'The person refused this.';
				const { all } = await turn('PROBE:shell:touch denied.txt');
				answer = async () => 'allow';
				must(!made('denied.txt'), 'it ran');
				must(said(all).join('').includes('The person refused'), said(all).join(''));
				return 'refused, with the reason';
			},
		],
		[
			'asks before an edit, and shows it',
			async () => {
				const add = '*** Begin Patch\n*** Add File: a.txt\n+one\n+two\n*** End Patch';
				await turn(free('apply_patch', add), accept);
				must(readFileSync(join(box.cwd, 'a.txt'), 'utf8') === 'one\ntwo\n', 'not written');
				const change =
					'*** Begin Patch\n*** Update File: a.txt\n@@\n one\n-two\n+three\n*** End Patch';
				const { all } = await turn(free('apply_patch', change), accept);
				const [done] = items(all, 'fileChange');
				const { diff } = done.params.item.changes[0];
				must(diff.includes('-two\n+three'), diff);
				return JSON.stringify(diff);
			},
		],
		[
			'sees a picture',
			async () => {
				const { all } = await turn('PROBE:look', undefined, [{ type: 'image', url: PIXEL }]);
				must(said(all).join('') === 'PICTURES image/png', said(all).join(''));
				return said(all).join('');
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
			'a model that writes scripts asks the same way',
			async () => {
				using = SCRIPTED;
				const seen = calls.length;
				const { all } = await turn('PROBE:shell:mkdir scripted', accept);
				must(made('scripted'), said(all).join('').slice(0, 200));
				const [done] = items(all, 'commandExecution');
				must(calls[seen]?.tool_use_id === done.params.item.id, 'the hook names another call');
				return `${calls[seen].tool_name} ${JSON.stringify(calls[seen].tool_input)}`;
			},
		],
		[
			'a running program can’t be typed into',
			async () => {
				const { all } = await turn(tool('exec_command', { cmd: 'cat > typed', tty: true }));
				must(!made('typed'), 'it started');
				must(said(all).join('').includes('disabled'), said(all).join(''));
				return 'no terminals';
			},
		],
		[
			'ends a stopped turn’s command only when told to',
			async () => {
				const { from, turnId } = await begin('PROBE:shell:sleep 60');
				accept(await rpc.wire.until('an approval request', from, isAsk));
				await Bun.sleep(300);
				await rpc.call('turn/interrupt', { threadId, turnId });
				await finish(from, 10_000);
				const running = () => rpc.call('thread/backgroundTerminals/list', { threadId });
				const [left] = (await running()).data;
				must(left?.command === 'sleep 60', 'nothing was left running');
				const { processId } = left;
				await rpc.call('thread/backgroundTerminals/terminate', { threadId, processId });
				must((await running()).data.length === 0, 'still running');
				return 'thread/backgroundTerminals/terminate';
			},
		],
		[
			'a subagent asks as well, after the turn that started it',
			async () => {
				const main = threadId;
				threadId = (await rpc.call('thread/start', { ...opts, model: SCRIPTED })).thread.id;
				const task = { task_name: 'helper', message: 'PROBE:shell:mkdir sub', fork_turns: 'none' };
				const { from } = await begin(tool('collaboration__spawn_agent', task));
				const ask = await rpc.wire.until('its approval request', from, isAsk);
				must(ask.params.threadId !== threadId, 'asked by the wrong thread');
				must(calls.at(-1).agent_id === ask.params.threadId, 'the hook does not say who');
				accept(ask);
				await finish(from, undefined, ask.params.threadId);
				must(made('sub'), 'not run when allowed');
				threadId = main;
				return 'its thread is named in the request and by the hook';
			},
		],
		[
			`waits ${holdMs / 1000} s for an answer`,
			async () => {
				await turn('PROBE:shell:mkdir late', async (a) => {
					await Bun.sleep(holdMs);
					accept(a);
				});
				must(made('late'), 'late approval was not honoured');
				// A script gives up on a call after 30 s, unless Codex is told
				// that it waits for something it doesn't know about.
				answer = async () => {
					await rpc.call('thread/increment_elicitation', { threadId });
					await Bun.sleep(holdMs);
					return 'allow';
				};
				const { from } = await begin('PROBE:shell:touch later.txt');
				const ran = (m: Json) => m.method === 'hook/completed';
				await rpc.wire.until('the hook', from, ran, holdMs + 25_000);
				must(!rpc.wire.since(from).some((m) => m.method === 'turn/completed'), 'it went on');
				await rpc.call('thread/decrement_elicitation', { threadId });
				await finish(from);
				answer = async () => 'allow';
				must(made('later.txt'), 'the call was given up on');
				return 'late approval honoured, by Codex and by the hook';
			},
		],
		[
			'resumes after the process is killed',
			async () => {
				await rpc.wire.kill();
				const old = rpc.wire.log;
				rpc = await open(bin, box, trusted);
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
		[
			'leaves the person’s settings as they were',
			async () => {
				must(readFileSync(config, 'utf8') === settings, readFileSync(config, 'utf8'));
				return 'config.toml unchanged';
			},
		],
	]);
	clearInterval(watching);
	await rpc.wire.kill();
	return { checks: list, log: rpc.wire.log };
}
