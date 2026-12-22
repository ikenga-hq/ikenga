// OpenCode over its own HTTP server (`opencode serve`), events by SSE.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CODEWORD, type MockModel } from './mock-model';
import { type Check, checks, type Line, live, must, type Sandbox, sandbox } from './wire';

type Json = any;
const AUTH = {
	authorization: `Basic ${btoa('opencode:probe')}`,
	'content-type': 'application/json',
};

class Server {
	readonly log: Line[] = [];
	private constructor(
		private readonly proc: Bun.Subprocess,
		readonly url: string
	) {}

	static async open(bin: string, box: Sandbox): Promise<Server> {
		const proc = Bun.spawn([bin, 'serve', '--port', '0', '--hostname', '127.0.0.1'], {
			cwd: box.cwd,
			env: box.env,
			stdout: 'pipe',
			stderr: 'ignore',
		});
		live.add(proc);
		void proc.exited.then(() => live.delete(proc));
		const dec = new TextDecoder();
		let out = '';
		for await (const c of proc.stdout) {
			out += dec.decode(c, { stream: true });
			const url = out.match(/http:\/\/[\d.]+:\d+/)?.[0];
			if (url) {
				const s = new Server(proc, url);
				await s.listen();
				return s;
			}
		}
		throw new Error(`opencode serve exited: ${out}`);
	}

	private async listen() {
		const res = await fetch(`${this.url}/event`, { headers: AUTH });
		must(res.body, 'no event stream');
		const body = res.body;
		void (async () => {
			const dec = new TextDecoder();
			let buf = '';
			for await (const c of body as unknown as AsyncIterable<Uint8Array>) {
				buf += dec.decode(c, { stream: true });
				const parts = buf.split('\n\n');
				buf = parts.pop() ?? '';
				for (const p of parts)
					if (p.startsWith('data: ')) this.log.push({ dir: 'out', msg: JSON.parse(p.slice(6)) });
			}
		})().catch(() => {});
	}

	async call(method: string, path: string, body?: Json): Promise<Json> {
		if (method !== 'GET') this.log.push({ dir: 'in', msg: { method, path, body } });
		const r = await fetch(this.url + path, {
			method,
			headers: AUTH,
			body: body && JSON.stringify(body),
			signal: AbortSignal.timeout(10_000),
		});
		const t = await r.text();
		must(r.ok, `${method} ${path}: ${r.status} ${t.slice(0, 200)}`);
		return t ? JSON.parse(t) : null;
	}

	async until(what: string, from: number, test: (m: Json) => boolean, ms = 20_000): Promise<Json> {
		for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) {
			const hit = this.log.slice(from).find((l) => l.dir === 'out' && test(l.msg));
			if (hit) return hit.msg;
		}
		const seen = [...new Set(this.log.slice(from).map((l) => l.msg.type))].join(', ');
		throw new Error(`timed out waiting for ${what}; saw ${seen}`);
	}

	async close() {
		this.proc.kill('SIGTERM');
		// It can wait for the event stream to be closed first, for good.
		const force = setTimeout(() => this.proc.kill('SIGKILL'), 2000);
		await this.proc.exited;
		clearTimeout(force);
	}
}

export async function probeOpencodeHttp(
	bin: string,
	model: MockModel,
	holdMs: number
): Promise<{ checks: Check[]; log: Line[] }> {
	const box = sandbox('opencode-http', {
		OPENCODE_DISABLE_AUTOUPDATE: '1',
		OPENCODE_DISABLE_MODELS_FETCH: '1',
		OPENCODE_SERVER_PASSWORD: 'probe',
		// As the driver has it: ask about everything, whatever the settings say.
		OPENCODE_PERMISSION: '{"?*":"ask"}',
	});
	writeFileSync(
		join(box.cwd, 'opencode.json'),
		JSON.stringify({
			model: 'probe/probe',
			small_model: 'probe/probe',
			permission: { '*': 'allow', bash: 'allow' },
			provider: {
				probe: {
					npm: '@ai-sdk/openai-compatible',
					options: { baseURL: `${model.url}/v1`, apiKey: 'probe' },
					models: { probe: { name: 'probe', tool_call: true, cost: { input: 1, output: 1 } } },
				},
			},
		})
	);
	let s = await Server.open(bin, box);
	let sid = '';
	const begin = async (text: string) => {
		const from = s.log.length;
		await s.call('POST', `/session/${sid}/prompt_async`, { parts: [{ type: 'text', text }] });
		return from;
	};
	const idle = (from: number, ms?: number) =>
		s.until(
			'the session to go idle',
			from,
			(m) => m.type === 'session.idle' && m.properties.sessionID === sid,
			ms
		);
	const lastText = async () =>
		(await s.call('GET', `/session/${sid}/message`))
			.at(-1)
			.parts.filter((p: Json) => p.type === 'text')
			.map((p: Json) => p.text)
			.join('');
	/** Any tool, called by the model; every permission it asks for is given. */
	const tool = async (name: string, input: Json) => {
		const from = await begin(`PROBE:tool:${name}:${btoa(JSON.stringify(input))}`);
		const seen = new Set<string>();
		const asked: Json[] = [];
		const done = idle(from);
		let over = false;
		void done.catch(() => {}).then(() => (over = true));
		while (!over) {
			for (const { msg } of s.log.slice(from)) {
				if (msg.type !== 'permission.asked' || seen.has(msg.properties.id)) continue;
				seen.add(msg.properties.id);
				asked.push(msg.properties);
				await s.call('POST', `/permission/${msg.properties.id}/reply`, { reply: 'once' });
			}
			await Bun.sleep(20);
		}
		await done;
		return asked;
	};
	const ask = async (cmd: string, reply: string, wait = 0) => {
		const from = await begin(`PROBE:shell:${cmd}`);
		const a = await s.until('a permission request', from, (m) => m.type === 'permission.asked');
		await Bun.sleep(wait);
		await s.call('POST', `/permission/${a.properties.id}/reply`, { reply });
		await idle(from);
	};
	const list = await checks('opencode-http', [
		[
			'refuses a caller without the password',
			async () => {
				const r = await fetch(`${s.url}/session`);
				must(r.status === 401, `answered ${r.status}`);
				return '401';
			},
		],
		[
			'streams text',
			async () => {
				sid = (await s.call('POST', '/session', {})).id;
				const from = await begin(`PROBE:text ${CODEWORD}`);
				await idle(from);
				const deltas = s.log.slice(from).filter((l) => l.msg.type === 'message.part.delta').length;
				must((await lastText()).includes('Hello'), 'no reply');
				must(deltas > 1, `only ${deltas} deltas`);
				return `${deltas} deltas`;
			},
		],
		[
			'asks, then runs when allowed',
			async () => {
				await ask('touch allowed.txt', 'once');
				must(existsSync(join(box.cwd, 'allowed.txt')), 'allowed command did not run');
				return 'reply "once" honoured';
			},
		],
		[
			'does not run when denied',
			async () => {
				await ask('touch denied.txt', 'reject');
				must(!existsSync(join(box.cwd, 'denied.txt')), 'denied command ran');
				return 'reply "reject" honoured';
			},
		],
		[
			'tells the model why it was denied, and goes on',
			async () => {
				const from = await begin('PROBE:shell:touch denied.txt');
				const a = await s.until('a request', from, (m) => m.type === 'permission.asked');
				const body = { reply: 'reject', message: 'Not today.' };
				await s.call('POST', `/permission/${a.properties.id}/reply`, body);
				await idle(from);
				must((await lastText()).includes('Not today.'), await lastText());
				return 'the reason reaches the model';
			},
		],
		[
			'asks before it edits',
			async () => {
				const path = join(box.cwd, 'note.txt');
				const [made] = await tool('write', { filePath: path, content: 'one\n' });
				const edit = { filePath: path, oldString: 'one', newString: 'two' };
				const [changed] = await tool('edit', edit);
				must(made?.permission === 'edit' && changed?.permission === 'edit', 'no request');
				must(readFileSync(path, 'utf8') === 'two\n', 'not edited');
				return changed.patterns.join(', ');
			},
		],
		[
			'asks for what a subagent does',
			async () => {
				const prompt = 'PROBE:shell:touch sub.txt';
				const input = { description: 'go', prompt, subagent_type: 'general' };
				const asked = await tool('task', input);
				must(existsSync(join(box.cwd, 'sub.txt')), 'not run');
				const kinds = asked.map((a) => `${a.permission}${a.sessionID === sid ? '' : ' (its own)'}`);
				must(kinds.join() === 'task,bash (its own)', kinds.join());
				return kinds.join(', ');
			},
		],
		[
			'asks a question and gets the answer',
			async () => {
				const from = await begin('PROBE:question');
				const first = await s.until(
					'a question or the end',
					from,
					(m) => m.type === 'question.asked' || m.type === 'session.idle'
				);
				must(
					first.type === 'question.asked',
					`no question; model saw: ${(await lastText()).slice(0, 200)}`
				);
				await s.call('POST', `/question/${first.properties.id}/reply`, { answers: [['Green']] });
				await idle(from);
				must((await lastText()).includes('Green'), 'answer lost');
				return 'question.asked, answered by POST';
			},
		],
		[
			'stops when interrupted, and carries on',
			async () => {
				const from = await begin('PROBE:slow');
				await s.until('slow text', from, (m) => m.type === 'message.part.delta');
				const t = Date.now();
				await s.call('POST', `/session/${sid}/abort`);
				await idle(from, 10_000);
				const took = Date.now() - t;
				await idle(await begin('PROBE:text'));
				must((await lastText()).includes('Hello'), 'no reply after the interrupt');
				return `stopped in ${took} ms`;
			},
		],
		[
			`waits ${holdMs / 1000} s for an answer`,
			async () => {
				await ask('touch late.txt', 'once', holdMs);
				must(existsSync(join(box.cwd, 'late.txt')), 'late approval was not honoured');
				return 'late approval honoured';
			},
		],
		[
			'resumes after the process is killed',
			async () => {
				await s.close();
				const old = s.log;
				s = await Server.open(bin, box);
				s.log.unshift(...old);
				const earlier = (await s.call('GET', `/session/${sid}/message`)).length;
				await idle(await begin('PROBE:recall'));
				must((await lastText()).includes('RECALL yes'), 'history missing');
				return `same session id, ${earlier} earlier messages readable`;
			},
		],
	]);
	await s.close();
	return { checks: list, log: s.log };
}
