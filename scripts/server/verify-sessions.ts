#!/usr/bin/env bun
// Conversations end to end (docs/chat/spec.md §11): a real `ikenga-server`
// running the real `claude`, `opencode` or `codex`, against the engine probe's
// scripted model.
// Throwaway home and data folder; no account, no network, no cost.
//
//   cargo build -p ikenga-server          (in src-tauri)
//   bun run scripts/server/verify-sessions.ts [path/to/ikenga-server] [claude|opencode|codex] [only]
//
// `only` runs the checks whose names start with it, such as Terminal.
// Exit 1 if a check fails. The server's own output is kept on failure.

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { CODEWORD, startMockModel } from '../engine-probe/mock-model';
import { sessionEngine } from './session-engine';
import { terminalChecks } from './session-terminal';

type Json = any;
const bin = resolve(process.argv[2] ?? 'src-tauri/target/debug/ikenga-server');
if (!existsSync(bin)) throw new Error(`${bin} is not built`);
const setUp = sessionEngine(process.argv[3]);
const only = process.argv[4] ?? '';

const TOKEN = 'verify-sessions-token';
const root = mkdtempSync(join(tmpdir(), 'ikenga-sessions-'));
const [home, data, work] = ['home', 'data', 'home/work'].map((d) => join(root, d));
for (const d of [home, data, work]) mkdirSync(d, { recursive: true });
const port = await new Promise<number>((res) => {
	const s = createServer().listen(0, '127.0.0.1', () => {
		const { port } = s.address() as { port: number };
		s.close(() => res(port));
	});
});
const model = startMockModel();
const engine = setUp({ home, work, modelUrl: model.url });
const BASE = `http://127.0.0.1:${port}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const env: Record<string, string> = {
	PATH: process.env.PATH ?? '',
	HOME: home,
	IKENGA_AUTH_TOKEN: TOKEN,
	...engine.env,
};
const log = openSync(join(root, 'server.log'), 'a');

async function start(...more: string[]) {
	const p = Bun.spawn(
		[
			bin,
			...['--host', '127.0.0.1', '--port', String(port)],
			...['--static-dir', work, '--data-dir', data],
			...more,
		],
		{ env, cwd: work, stdout: log, stderr: log }
	);
	for (let i = 0; i < 100; i++) {
		if (
			await fetch(`${BASE}/api/health`).then(
				(r) => r.ok,
				() => false
			)
		)
			return p;
		if (p.exitCode !== null) break;
		await sleep(100);
	}
	throw new Error(`the server did not start; see ${root}/server.log`);
}

async function rpc(cmd: string, args: Json = {}): Promise<Json> {
	const r = await fetch(`${BASE}/api/rpc`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
		body: JSON.stringify({ cmd, args }),
	});
	const body: Json = await r.json();
	if (!body.ok) throw new Error(String(body.error));
	return body.data;
}

/** One device: everything it was sent, and waits that look from a mark. */
class Device {
	got: Json[] = [];
	private constructor(readonly ws: WebSocket) {}

	static async open(id: string, from: Json = {}) {
		const ws = new WebSocket(`${BASE.replace('http', 'ws')}/ws/chat/${id}?token=${TOKEN}`);
		const d = new Device(ws);
		ws.onmessage = (e) => void d.got.push(JSON.parse(String(e.data)));
		await new Promise((res, rej) => {
			ws.onopen = res;
			ws.onerror = rej;
		});
		d.send({ type: 'attach', ...from });
		await d.until('hello', 0, (m) => m.type === 'hello');
		return d;
	}
	send(m: Json) {
		this.ws.send(JSON.stringify(m));
	}
	async until(what: string, from: number, pred: (m: Json) => boolean, ms = 15_000): Promise<Json> {
		for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) {
			const hit = this.got.slice(from).find(pred);
			if (hit) return hit;
		}
		throw new Error(`no ${what}; last: ${JSON.stringify(this.got.slice(-4))}`);
	}
	event(type: string, from: number) {
		return this.until(type, from, (m) => m.event?.type === type).then((m) => m.event);
	}
	prompt(text: string, attachments: string[] = []) {
		const from = this.got.length;
		const content: Json[] = attachments.map((id) => ({ type: 'attachment', id }));
		content.push({ type: 'text', text });
		this.send({ type: 'prompt', client_id: crypto.randomUUID(), content });
		return from;
	}
	/** Send, optionally act on what it asks, and wait for the end. */
	async turn(text: string, onAsk?: (ask: Json) => unknown, attachments: string[] = []) {
		const from = this.prompt(text, attachments);
		if (onAsk) {
			const isAsk = (m: Json) => /^(ask|question)_opened$/.test(m.event?.type);
			await onAsk((await this.until('an ask', from, isAsk)).event);
		}
		const end = await this.event('turn_ended', from);
		await this.until('idle', from, (m) => m.type === 'state' && m.session.state === 'idle');
		// Up to its end: a waiting prompt starts the next one at once.
		const own = this.got.slice(from, this.got.findIndex((m) => m.event === end) + 1);
		return { end, said: said(own), events: own.flatMap((m) => (m.event ? [m.event] : [])) };
	}
	seqs() {
		return this.got.filter((m) => m.type === 'event').map((m) => m.seq as number);
	}
}
const said = (all: Json[]) =>
	all
		.filter((m) => m.event?.sessionUpdate === 'agent_message_chunk')
		.map((m) => m.event.content.text)
		.join('');
const attachments = (id: string, more = '', init: RequestInit = {}) =>
	fetch(`${BASE}/api/sessions/${id}/attachments${more}`, {
		...init,
		headers: { authorization: `Bearer ${TOKEN}` },
	});
async function attach(id: string, name: string, body: BodyInit): Promise<Json> {
	const query = `?name=${encodeURIComponent(name)}`;
	const r = await attachments(id, query, { method: 'POST', body });
	const said = await r.text();
	if (!r.ok) throw new Error(`upload: ${r.status} ${said}`);
	return JSON.parse(said);
}
const create = (more: Json = {}) =>
	rpc('session_create', { cwd: work, engineId: engine.id, ...more });
const decide = (ask: Json, decision: string) =>
	rpc('permission_decide', { notificationId: ask.notification_id, decision });
/** Processes working in the conversation's folder (Linux). */
const engines = () =>
	process.platform !== 'linux'
		? []
		: readdirSync('/proc').filter((pid) => {
				try {
					return (
						readlinkSync(`/proc/${pid}/cwd`) === work &&
						readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(engine.mark)
					);
				} catch {
					return false;
				}
			});
function must(ok: unknown, why: string): asserts ok {
	if (!ok) throw new Error(why);
}

// Each check continues the conversation the last one left, so the first
// failure is the only one that means anything.
let failed = false;
async function check(name: string, run: () => Promise<string | undefined>) {
	if (!name.startsWith(only)) return;
	if (failed) return console.log(`SKIP  ${name}`);
	try {
		console.log(`PASS  ${name}  ${(await run()) ?? ''}`);
	} catch (e) {
		failed = true;
		console.log(`FAIL  ${name}  ${e instanceof Error ? e.message : e}`);
	}
}

/** Any tool of the engine, called by the model. */
const tool = (name: string, input: Json) => `PROBE:tool:${name}:${btoa(JSON.stringify(input))}`;
/** The same, for a tool that takes plain text. */
const free = (name: string, text: string) => `PROBE:free:${name}:${btoa(text)}`;

const asked = (events: Json[]) => events.filter((e) => e.type === 'ask_opened');
const calls = (events: Json[]) => events.filter((e) => e.sessionUpdate === 'tool_call');
async function setMode(d: Device, mode: string) {
	const from = d.got.length;
	d.send({ type: 'set_mode', mode });
	await d.until('the mode', from, (m) => m.re === 'set_mode' && m.type === 'ack');
}

/** Claude's own auto mode. Its safety check runs at Anthropic, so what it
 *  allows and stops can't be tried here: only that it is in that mode, and
 *  that without the check nothing risky runs. */
async function onlyClaude() {
	const made = await create({ model: 'claude-opus-5-6', mode: 'autoReview' });
	const d = await Device.open(made.id);
	await check('Claude: Auto works in the project, and runs nothing risky unchecked', async () => {
		const { events, said } = await d.turn('PROBE:shell:touch auto.txt');
		must(asked(events).length === 0 && existsSync(join(work, 'auto.txt')), said);
		const path = join(home, 'auto.txt');
		// Without the check Claude calls the turn failed.
		const from = d.prompt(tool('Write', { file_path: path, content: 'x' }));
		const why = (await d.until('why', from, (m) => m.event?.code === 'engine_warning')).event;
		await d.event('turn_ended', from);
		must(!existsSync(path), 'it wrote outside the project');
		must(why.message.includes('Auto mode'), why.message);
		const { mode } = await rpc('session_get', { sessionId: made.id });
		must(mode === 'autoReview', `it is in ${mode}`);
		return why.message.slice(0, 60);
	});
	await check('Claude: a model without Auto says so, and keeps the mode it was in', async () => {
		await setMode(d, 'default');
		d.send({ type: 'set_model', model: 'claude-3-5-haiku-20241022' });
		const from = d.got.length;
		d.send({ type: 'set_mode', mode: 'autoReview' });
		const { message } = (await d.until('a refusal', from, (m) => m.event?.code === 'mode_refused'))
			.event;
		const { mode } = await rpc('session_get', { sessionId: made.id });
		must(mode === 'default', `it is in ${mode}`);
		return message;
	});
	d.ws.close();
	await rpc('session_delete', { sessionId: made.id });
}

/** What Ikenga itself has to see to with OpenCode, which left alone asks
 *  about almost nothing (`session_host::opencode::policy`). */
async function onlyOpenCode(d: Device) {
	const call = (events: Json[]) => calls(events)[0];
	const mode = (mode: string) => setMode(d, mode);
	const write = (path: string, content = 'one\n') => tool('write', { filePath: path, content });

	await check('OpenCode: says which models it has', async () => {
		const models: string[] = await rpc('session_models', { engineId: 'opencode', cwd: work });
		must(models.includes('probe/probe-two'), JSON.stringify(models));
		return `${models.length} models`;
	});
	await check('OpenCode: an edit is shown as one, and asks', async () => {
		const path = join(work, 'a.txt');
		const { events } = await d.turn(write(path), (a) => {
			must(a.tool === 'Write', JSON.stringify(a));
			return decide(a, 'allow_once');
		});
		must(readFileSync(path, 'utf8') === 'one\n', 'not written');
		const { kind, content, locations } = call(events);
		must(kind === 'edit' && locations[0].path === path, JSON.stringify(call(events)));
		must(content[0].newText === 'one\n', JSON.stringify(content));
		return undefined;
	});
	await check('OpenCode: accepting edits stays in the project, and off its settings', async () => {
		await mode('auto');
		const path = join(work, 'a.txt');
		const edit = tool('edit', { filePath: path, oldString: 'one', newString: 'two' });
		const { events } = await d.turn(edit);
		must(asked(events).length === 0, 'it asked');
		must(readFileSync(path, 'utf8') === 'two\n', 'not edited');
		const outside = join(home, 'outside.txt');
		for (const file of [outside, join(work, 'opencode.json')]) {
			const was = existsSync(file) && readFileSync(file, 'utf8');
			const { events } = await d.turn(write(file), (a) => decide(a, 'deny'));
			must(asked(events).length === 1, `${file}: ${asked(events).length} asks`);
			must((existsSync(file) && readFileSync(file, 'utf8')) === was, `${file} was written`);
		}
		const allowed = await d.turn(write(outside), (a) => decide(a, 'allow_once'));
		must(asked(allowed.events).length === 1, 'asked twice about one call');
		must(existsSync(outside), 'not written when allowed');
		return undefined;
	});
	await check('OpenCode: planning changes nothing', async () => {
		await mode('plan');
		const { events, said } = await d.turn(write(join(work, 'plan.txt')));
		must(!existsSync(join(work, 'plan.txt')) && asked(events).length === 0, said);
		must(said.includes('planning'), said);
		await mode('default');
		return said.slice(0, 90);
	});
	await check('OpenCode: subagents ask too, whatever the project says', async () => {
		for (const agent of ['general', 'loose']) {
			const file = join(work, `${agent}.txt`);
			const prompt = `PROBE:shell:touch ${file}`;
			const run = tool('task', { description: 'go', prompt, subagent_type: agent });
			const { events } = await d.turn(run, async (a) => {
				must(!existsSync(file), `${agent} did not ask`);
				await decide(a, 'allow_once');
			});
			must(existsSync(file), `${agent}: not run when allowed`);
			const [task, inner] = calls(events);
			const parent = inner?._meta.ikenga.parentToolUseId;
			must(parent === task.toolCallId, JSON.stringify(calls(events)));
		}
		return undefined;
	});
	await check('OpenCode: stopping also stops the subagent', async () => {
		const prompt = 'PROBE:shell:sleep 2; touch after-stop.txt';
		const run = tool('task', { description: 'go', prompt, subagent_type: 'general' });
		const from = d.prompt(run);
		await decide(await d.event('ask_opened', from), 'allow_once');
		await sleep(500);
		d.send({ type: 'cancel' });
		must((await d.event('turn_ended', from)).reason === 'cancelled', 'not cancelled');
		await sleep(2500);
		must(!existsSync(join(work, 'after-stop.txt')), 'it went on');
		return undefined;
	});
	await check('OpenCode: what the person forbids stays forbidden', async () => {
		const { events, said } = await d.turn('PROBE:shell:rm a.txt');
		must(existsSync(join(work, 'a.txt')) && asked(events).length === 0, said);
		return said.slice(0, 90);
	});
	await check('OpenCode: a patch over two files is one question with both', async () => {
		const other: string = (await create({ model: 'probe/gpt-5-probe' })).id;
		const o = await Device.open(other);
		const patchText = [
			'*** Begin Patch',
			`*** Add File: ${join(work, 'p.txt')}`,
			'+new',
			`*** Update File: ${join(work, 'a.txt')}`,
			'@@',
			'-two',
			'+three',
			'*** End Patch',
		].join('\n');
		const { events, said } = await o.turn(tool('apply_patch', { patchText }), (a) =>
			decide(a, 'allow_once')
		);
		must(readFileSync(join(work, 'a.txt'), 'utf8') === 'three\n', said);
		const { content, locations } = call(events);
		must(content.length === 2 && locations.length === 2, JSON.stringify(call(events)));
		must(content[1].oldText === 'two\n' && content[1].newText === 'three\n', content[1].oldText);
		await rpc('session_delete', { sessionId: other });
		return undefined;
	});
	await check('OpenCode: a stopped question is over, and the cost adds up', async () => {
		const from = d.prompt('PROBE:shell:touch never.txt');
		await d.event('ask_opened', from);
		d.send({ type: 'cancel' });
		const end = await d.event('turn_ended', from);
		must(end.reason === 'cancelled', JSON.stringify(end));
		await d.event('ask_resolved', from);
		const next = await d.turn('PROBE:text');
		must(next.end.reason === 'end_turn', JSON.stringify(next.end));
		must(
			next.end.cost_usd > 0 && next.end.cost_total_usd > next.end.cost_usd,
			JSON.stringify(next.end)
		);
		must(next.end.usage.output_tokens === 5, JSON.stringify(next.end.usage));
		must(!existsSync(join(work, 'never.txt')), 'it ran');
		return `$${next.end.cost_total_usd.toFixed(6)}`;
	});
}

/** What Ikenga itself has to see to with Codex: its own questions leave out
 *  what a saved rule or a tool server's settings allow, pictures, and typing
 *  into a running program (`session_host::codex`). */
async function onlyCodex(d: Device) {
	const mode = (mode: string) => setMode(d, mode);
	const at = (name: string) => join(work, name);
	const add = (path: string, line = 'one') =>
		`*** Begin Patch\n*** Add File: ${path}\n+${line}\n*** End Patch`;
	const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
	const settings = join(home, '.codex/config.toml');
	const before = read(settings);
	/** Codex has two kinds of subagents, and a conversation keeps the kind of
	 *  the model it began with. */
	const kinds = [
		{
			model: engine.model('probe-two'),
			spawn: (task_name: string, message: string) =>
				tool('collaboration__spawn_agent', { task_name, message, fork_turns: 'none' }),
		},
		{
			model: 'gpt-5.6-luna',
			spawn: (_: string, message: string) => tool('multi_agent_v1__spawn_agent', { message }),
		},
	];
	const withSubagents = async (run: (o: Device, kind: (typeof kinds)[0]) => Promise<void>) => {
		for (const kind of kinds) {
			const { id } = await create({ model: kind.model });
			await run(await Device.open(id), kind).catch((e) => {
				throw new Error(`${kind.model}: ${e.message}`);
			});
			await rpc('session_delete', { sessionId: id });
		}
	};

	// Asked now, answered at the end: scripts give up on a call after 30 s.
	const slow: string = (await create({ model: engine.model('probe-two') })).id;
	const s = await Device.open(slow);
	const waiting = s.prompt('PROBE:shell:touch late-answer.txt');
	const since = Date.now();

	await check('Codex: says which models it has', async () => {
		const models: string[] = await rpc('session_models', { engineId: 'codex', cwd: work });
		must(models.includes(engine.model('probe-two')), JSON.stringify(models));
		return `${models.length} models`;
	});
	await check('Codex: looking around in the project is not asked about', async () => {
		await Bun.write(at('look.txt'), 'SPARROW');
		for (const command of ['cat look.txt', 'ls | head -5', "sed -n '1,9p' look.txt"]) {
			const { events } = await d.turn(`PROBE:shell:${command}`);
			must(asked(events).length === 0 && calls(events).length === 1, command);
		}
		for (const command of [
			'cat ../outside',
			'cat look.txt > copy.txt',
			'ls /',
			'rg SPARROW .',
			'sed -n 1p -i look.txt',
			"sed -n 1p '-e1e touch copy.txt' look.txt",
		]) {
			const { events } = await d.turn(`PROBE:shell:${command}`, (a) => decide(a, 'deny'));
			must(asked(events).length === 1, command);
		}
		must(!existsSync(at('copy.txt')) && read(at('look.txt')) === 'SPARROW', 'it ran');
		return undefined;
	});
	await check('Codex: saved rules, the person’s or the project’s, answer nothing', async () => {
		for (const [command, made] of [
			['touch rule.txt', 'rule.txt'],
			['mkdir rule', 'rule'],
		]) {
			await d.turn(`PROBE:shell:${command}`, (a) => decide(a, 'deny'));
			must(!existsSync(at(made)), `${command} ran`);
			const { events } = await d.turn(`PROBE:shell:${command}`, (a) => decide(a, 'allow_once'));
			must(existsSync(at(made)) && asked(events).length === 1, `${command}: when allowed`);
		}
		return undefined;
	});
	await check('Codex: what the person forbids stays forbidden, even when allowed', async () => {
		const { said } = await d.turn('PROBE:shell:rm look.txt', (a) => decide(a, 'allow_once'));
		must(existsSync(at('look.txt')), said);
		return said.slice(0, 90);
	});
	await check('Codex: a tool server asks, whatever its settings and its tools say', async () => {
		for (const name of ['write', 'look']) {
			const run = tool(`mcp__acme__${name}`, { what: 'x' });
			const was = read(at('acme.log'));
			await d.turn(run, (a) => {
				must(a.tool === `mcp__acme__${name}`, JSON.stringify(a));
				return decide(a, 'deny');
			});
			must(read(at('acme.log')) === was, `${name} ran`);
			const { events, said } = await d.turn(run, (a) => decide(a, 'allow_once'));
			must(asked(events).length === 1, `${name}: ${asked(events).length} asks`);
			must(said.includes(`did ${name}`), said);
		}
		return undefined;
	});
	await check('Codex: a picture outside the project is not opened unasked', async () => {
		const { events } = await d.turn(tool('view_image', { path: '/etc/x.png' }), (a) =>
			decide(a, 'deny')
		);
		must(asked(events)[0].tool === 'Read', JSON.stringify(asked(events)));
		const own = await d.turn(tool('view_image', { path: at('chart.png') }));
		must(asked(own.events).length === 0, 'it asked about one in the project');
		return undefined;
	});
	await check('Codex: a program it started can’t be typed into', async () => {
		const { events, said } = await d.turn(
			tool('exec_command', { cmd: 'cat > typed.txt', tty: true }),
			(a) => decide(a, 'allow_once')
		);
		must(said.includes('disabled'), said);
		must(calls(events).length === 1, JSON.stringify(calls(events)));
		return said.slice(0, 100);
	});
	await check('Codex: an edit is shown as one, and asks once', async () => {
		const { events } = await d.turn(free('apply_patch', add('a.txt')), (a) => {
			must(a.tool === 'Write', JSON.stringify(a));
			return decide(a, 'allow_once');
		});
		must(read(at('a.txt')) === 'one\n', 'not written');
		must(asked(events).length === 1, `${asked(events).length} asks`);
		const [{ kind, content, locations }] = calls(events);
		must(kind === 'edit' && locations[0].path === at('a.txt'), JSON.stringify(locations));
		must(content[0].newText === 'one\n' && content[0].oldText === null, JSON.stringify(content));
		return undefined;
	});
	await check('Codex: a patch over two files is one question with both', async () => {
		const patch = [
			'*** Begin Patch',
			'*** Add File: p.txt',
			'+new',
			'*** Update File: a.txt',
			'@@',
			'-one',
			'+two',
			'*** End Patch',
		].join('\n');
		const { events } = await d.turn(free('apply_patch', patch), (a) => decide(a, 'allow_once'));
		must(read(at('a.txt')) === 'two\n' && asked(events).length === 1, 'not once, or not at all');
		const [{ content, locations }] = calls(events);
		must(content.length === 2 && locations.length === 2, JSON.stringify(content));
		must(content[1].oldText === 'one\n' && content[1].newText === 'two\n', content[1].oldText);
		// The same as a command.
		const command = `apply_patch <<'EOF'\n${add('heredoc.txt')}\nEOF\n`;
		const typed = await d.turn(tool('exec_command', { cmd: command }), (a) =>
			decide(a, 'allow_once')
		);
		must(read(at('heredoc.txt')) === 'one\n', typed.said);
		must(asked(typed.events).length === 1, 'asked twice about one call');
		return undefined;
	});
	await check('Codex: accepting edits stays in the project, and off its settings', async () => {
		await mode('auto');
		const { events } = await d.turn(free('apply_patch', add('auto.txt')));
		must(asked(events).length === 0 && read(at('auto.txt')) === 'one\n', 'not edited unasked');
		for (const file of [join(home, 'outside.txt'), at('.codex/more.toml'), at('.git/x')]) {
			const { events } = await d.turn(free('apply_patch', add(file)), (a) => decide(a, 'deny'));
			must(asked(events).length === 1 && !existsSync(file), file);
		}
		await d.turn('PROBE:shell:touch auto-command.txt', (a) => decide(a, 'deny'));
		must(!existsSync(at('auto-command.txt')), 'a command ran');
		return undefined;
	});
	await check('Codex: planning changes nothing', async () => {
		await mode('plan');
		const { events, said } = await d.turn(free('apply_patch', add('plan.txt')));
		must(!existsSync(at('plan.txt')) && asked(events).length === 0, said);
		must(said.includes('planning'), said);
		const plan = '<proposed_plan>\n# Do it\n</proposed_plan>\n';
		const planned = await d.turn(`PROBE:say:${btoa(plan)}`);
		must(planned.said.includes('# Do it'), planned.said);
		await mode('default');
		return said.slice(0, 90);
	});
	await check('Codex: subagents ask too, and the turn waits for them', async () => {
		await withSubagents(async (o, { model, spawn }) => {
			const file = `sub-${model}.txt`;
			const { events } = await o.turn(spawn('go', `PROBE:shell:touch ${file}`), async (a) => {
				must(!existsSync(at(file)), 'it did not ask');
				await decide(a, 'allow_once');
			});
			must(existsSync(at(file)), 'not run when allowed');
			const [task, inner] = calls(events);
			must(task._meta.ikenga.toolName === 'Task', JSON.stringify(task));
			const parent = inner?._meta.ikenga.parentToolUseId;
			must(parent === task.toolCallId, JSON.stringify(calls(events)));
			must(events.filter((e) => e.type === 'turn_ended').length === 1, 'ended twice');
		});
		return undefined;
	});
	await check('Codex: stopping ends what is running, its own and a subagent’s', async () => {
		const stops = async (o: Device, file: string, prompt: string) => {
			const from = o.prompt(prompt);
			await decide(await o.event('ask_opened', from), 'allow_once');
			await sleep(500);
			const t = Date.now();
			o.send({ type: 'cancel' });
			must((await o.event('turn_ended', from)).reason === 'cancelled', 'not cancelled');
			must(Date.now() - t < 2000, `took ${Date.now() - t} ms`);
			await sleep(1800);
			must(!existsSync(at(file)), 'it went on');
		};
		const run = (file: string) => `PROBE:shell:sleep 2; touch ${file}`;
		await stops(d, 'after-stop.txt', run('after-stop.txt'));
		await withSubagents((o, { model, spawn }) => {
			const file = `after-stop-${model}.txt`;
			return stops(o, file, spawn('slow', run(file)));
		});
		return undefined;
	});
	await check('Codex: a stopped question is over, and does not end the next turn', async () => {
		const from = d.prompt('PROBE:shell:touch never.txt');
		await d.event('ask_opened', from);
		d.send({ type: 'cancel' });
		must((await d.event('turn_ended', from)).reason === 'cancelled', 'not cancelled');
		await d.event('ask_resolved', from);
		const { end } = await d.turn('PROBE:text');
		must(end.reason === 'end_turn', JSON.stringify(end));
		must(end.usage.input_tokens === 10 && end.usage.output_tokens === 5, JSON.stringify(end));
		must(!existsSync(at('never.txt')), 'it ran');
		return undefined;
	});
	await check('Codex: an approval counts however late it comes', async () => {
		await sleep(Math.max(0, 33_000 - (Date.now() - since)));
		const ask = await s.event('ask_opened', waiting);
		must(!s.got.some((m) => m.event?.type === 'turn_ended'), 'the turn went on without it');
		await decide(ask, 'allow_once');
		await s.event('turn_ended', waiting);
		must(existsSync(at('late-answer.txt')), 'not run when allowed');
		await rpc('session_delete', { sessionId: slow });
		return `after ${Math.round((Date.now() - since) / 1000)} s`;
	});
	await check('Codex: the person’s own settings are as they were', async () => {
		must(read(settings) === before, read(settings) ?? 'gone');
		return undefined;
	});
}

let server = await start();
try {
	await rpc('settings_write_field', {
		scope: 'personal',
		field: 'workspace.conversations',
		value: true,
	});
	const id: string = (await create()).id;
	let d = await Device.open(id);
	const epoch: string = d.got.find((m) => m.type === 'hello').epoch;

	await check('streams a reply, once', async () => {
		const { end, said } = await d.turn(`PROBE:text ${CODEWORD}`);
		must(end.reason === 'end_turn', JSON.stringify(end));
		must(said === 'Hello from the scripted model.', `said: ${said}`);
		return said;
	});
	await check('asks, and runs when allowed', async () => {
		const { end, said } = await d.turn('PROBE:shell:touch allowed.txt', (a) =>
			decide(a, 'allow_once')
		);
		must(existsSync(join(work, 'allowed.txt')), `did not run: ${said}`);
		return end.reason;
	});
	await check('does not run when denied', async () => {
		const { end, said } = await d.turn('PROBE:shell:touch denied.txt', (a) => decide(a, 'deny'));
		must(!existsSync(join(work, 'denied.txt')), 'it ran');
		return `${end.reason}: ${said.slice(0, 80)}`;
	});
	await check('reads an attachment without asking, and nothing else beside it', async () => {
		const note = await attach(id, 'my note.txt', 'TURTLE is the magic word');
		must(note.path.startsWith(join(data, 'session-files', id)), note.path);
		const read = await d.turn(`PROBE:read:${note.path}`, undefined, [note.attachmentId]);
		const asked = read.events.filter((e) => e.type === 'ask_opened');
		must(asked.length === 0, `it asked: ${JSON.stringify(asked)}`);
		must(read.said.includes('TURTLE'), read.said);
		const other = join(data, 'session-files', 'other.txt');
		await Bun.write(other, 'not for this conversation');
		const refused = await d.turn(`PROBE:read:${other}`, (a) => decide(a, 'deny'));
		must(!refused.said.includes('not for this'), refused.said);
		const { name } = read.events.find((e) => e.type === 'user_message').from;
		must(name, 'the message does not say which device sent it');
		return `from ${name}`;
	});
	await check('sees a picture', async () => {
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
			'base64'
		);
		const { attachmentId, mime } = await attach(id, 'dot', png);
		must(mime === 'image/png', mime);
		const { said } = await d.turn('PROBE:look', undefined, [attachmentId]);
		must(said === 'PICTURES image/png', said);
		const back = await attachments(id, `/${attachmentId}`);
		must(Buffer.from(await back.arrayBuffer()).equals(png), 'it came back different');
		const taken = await attachments(id, `/${attachmentId}`, { method: 'DELETE' });
		must(taken.status === 409, `a sent one was taken back: ${taken.status}`);
		return said;
	});
	await check('shows the file a command made', async () => {
		const run = 'PROBE:shell:printf x > chart.png; echo saved chart.png';
		const { events } = await d.turn(run, (a) => decide(a, 'allow_once'));
		const made = events.filter((e) => e.type === 'file');
		must(made.length === 1 && made[0].path === join(work, 'chart.png'), JSON.stringify(made));
		return made[0].mime;
	});
	await check('asks a question and hears the answer', async () => {
		const { said } = await d.turn('PROBE:question', (a) => {
			must(a.type === 'question_opened', JSON.stringify(a));
			d.send({
				type: 'answer_question',
				request_id: a.request_id,
				answers: { 'Which colour?': 'Green' },
			});
		});
		must(said.includes('Green'), said);
		return said.slice(0, 80);
	});
	await check('stops when told, and goes on in the same conversation', async () => {
		const from = d.prompt('PROBE:slow');
		await d.until('text', from, (m) => m.event?.sessionUpdate === 'agent_message_chunk');
		const t = Date.now();
		d.send({ type: 'cancel' });
		const end = await d.event('turn_ended', from);
		must(end.reason === 'cancelled', JSON.stringify(end));
		const ms = Date.now() - t;
		const { said } = await d.turn('PROBE:recall');
		must(said === 'RECALL yes', said);
		return `stopped in ${ms} ms`;
	});
	await check('changes the model and the mode', async () => {
		for (const m of [
			{ type: 'set_model', model: engine.model('probe-two') },
			{ type: 'set_mode', mode: 'plan' },
			{ type: 'set_mode', mode: 'default' },
		]) {
			const from = d.got.length;
			d.send(m);
			const r = await d.until('an answer', from, (x) => x.re === m.type);
			must(r.type === 'ack', JSON.stringify(r));
		}
		const { said } = await d.turn('PROBE:recall');
		must(said === 'RECALL yes', said);
		const row = await rpc('session_get', { sessionId: id });
		const notes = d.got.filter((m) => m.event?.type === 'notice').map((m) => m.event);
		must(row.model === engine.model('probe-two') && row.mode === 'default', JSON.stringify(notes));
		const from = d.got.length;
		d.send({ type: 'set_model', model: engine.model('no-such-model') });
		await d.until('a refusal', from, (m) => m.event?.code === 'model_refused');
		await d.turn('PROBE:text');
		const { model } = await rpc('session_get', { sessionId: id });
		must(model === engine.model('probe-two'), `kept a refused model: ${model}`);
		return 'and drops a model it refuses';
	});
	await check('skips all permissions while told to, and asks again after', async () => {
		await setMode(d, 'bypassPermissions');
		const beside = join(home, 'skipped.txt');
		const { events, said } = await d.turn(`PROBE:shell:touch skipped.txt '${beside}'`);
		must(asked(events).length === 0, `it asked: ${JSON.stringify(asked(events))}`);
		must(existsSync(join(work, 'skipped.txt')) && existsSync(beside), `did not run: ${said}`);
		// A question to the person is still theirs.
		await d.turn('PROBE:question', (a) => {
			must(a.type === 'question_opened', JSON.stringify(a));
			const answers = { 'Which colour?': 'Red' };
			d.send({ type: 'answer_question', request_id: a.request_id, answers });
		});
		const { mode } = await rpc('session_get', { sessionId: id });
		must(mode === 'bypassPermissions', `it is in ${mode}`);
		await setMode(d, 'default');
		const after = await d.turn('PROBE:shell:touch after.txt', (a) => decide(a, 'deny'));
		must(asked(after.events).length === 1 && !existsSync(join(work, 'after.txt')), after.said);
		return undefined;
	});
	if (engine.id === 'claude-code') await onlyClaude();
	if (engine.id === 'opencode') await onlyOpenCode(d);
	if (engine.id === 'codex') {
		// In one of their own: the checks below replay all of `d`, and a device
		// that is new to a conversation gets its last 200 events.
		const own: string = (await create({ model: engine.model('probe-two') })).id;
		await onlyCodex(await Device.open(own));
		await rpc('session_delete', { sessionId: own });
	}
	await check('finishes with nobody watching, and another device sees it all', async () => {
		const last = d.seqs().at(-1);
		const from = d.prompt('PROBE:shell:sleep 2; touch alone.txt');
		await decide(await d.event('ask_opened', from), 'allow_once');
		d.ws.close();
		for (let i = 0; i < 100 && (await rpc('session_get', { sessionId: id })).state !== 'idle'; i++)
			await sleep(100);
		must(existsSync(join(work, 'alone.txt')), 'the turn did not finish');
		const all = await Device.open(id);
		await all.until('the whole log', 0, () => all.seqs().length >= (last ?? 0) + 5, 5000);
		await sleep(300);
		const seqs = all.seqs();
		must(
			seqs.every((s, i) => s === i + 1),
			JSON.stringify(seqs)
		);
		d = await Device.open(id, { epoch, after_seq: d.seqs().at(-1) });
		await d.event('turn_ended', 0);
		return `${seqs.length} events`;
	});
	const over = new Map<string, Device>();
	const on = async (s: string) => {
		const open = over.get(s);
		if (open?.ws.readyState === WebSocket.OPEN) return open;
		const fresh = await Device.open(s);
		const { last_seq } = fresh.got.find((m) => m.type === 'hello');
		if (last_seq) await fresh.until('the history', 0, (m) => m.seq === last_seq);
		over.set(s, fresh);
		return fresh;
	};
	await terminalChecks(
		check,
		{
			create: async (cwd) => (await create({ cwd })).id,
			turn: async (s, text) => (await (await on(s)).turn(text)).said,
			refused: async (s, text) => {
				const o = await on(s);
				return (await o.until('an answer', o.prompt(text), (m) => m.re === 'prompt')).code;
			},
			call: rpc,
			type: (pty, data) => rpc('pty_write', { id: pty, data }),
			crash: async () => {
				server.kill('SIGKILL');
				await server.exited;
				server = await start();
			},
		},
		{ engine, work, env, asked: model.requests }
	);
	d = await Device.open(id, { epoch, after_seq: d.seqs().at(-1) });
	// The restart left the first conversation without an engine.
	await d.turn('PROBE:text');
	await check('a server stopped mid-turn says so, and picks up after', async () => {
		const from = d.prompt('PROBE:slow');
		await d.until('text', from, (m) => m.event?.sessionUpdate === 'agent_message_chunk');
		await d.until('queued', d.prompt('PROBE:text'), (m) => m.status === 'queued');
		must(process.platform !== 'linux' || engines().length === 1, `engines: ${engines()}`);
		server.kill('SIGKILL');
		await server.exited;
		server = await start();
		const row = await rpc('session_get', { sessionId: id });
		must(row.state === 'interrupted', JSON.stringify(row));
		must(engines().length === 0, `the old engine is still running: ${engines()}`);
		const at = { epoch, after_seq: d.seqs().at(-1) };
		d = await Device.open(id, at);
		must((await d.event('turn_ended', 0)).reason === 'interrupted', 'not interrupted');
		const queue = await d.until('the held queue', 0, (m) => m.type === 'queued');
		must(queue.held === 'interrupted' && queue.prompts.length === 1, JSON.stringify(queue));
		const { said } = await d.turn('PROBE:recall');
		must(said === 'RECALL yes', said);
		await d.until('the held one, after', 0, () => {
			const ends = d.got.filter((m) => m.event?.type === 'turn_ended');
			return ends.length === 3 && ends.at(-1).event.reason === 'end_turn';
		});
		return 'SIGKILL, restart, resume; the queue was held, then followed';
	});
	/** Everything a search answers, however many steps it takes. */
	const search = async (query: string) => {
		const titles: Json[] = [];
		const found: Json[] = [];
		let next: string | null = null;
		do {
			const r: Json = await rpc('session_search', { query, next });
			titles.push(...r.titles);
			found.push(...r.found);
			next = r.next;
		} while (next);
		return { titles, found };
	};
	await check('finds what was said, where it was said, and not what tools printed', async () => {
		const t = await d.turn('PROBE:text PLATYPUS');
		const { found } = await search('platypus');
		const mine = found.find((f) => f.id === id);
		must(mine?.matches[0].from === 'person', JSON.stringify(found));
		const at = d.got.find((m) => m.type === 'event' && m.seq === mine.matches[0].seq);
		must(at?.event.type === 'user_message', `event ${mine.matches[0].seq}: ${JSON.stringify(at)}`);
		// Across the pieces it arrived in.
		const words = t.said.trim();
		must(words.length > 3, 'nothing was said');
		const said = (await search(words)).found.find((f) => f.id === id);
		must(said?.matches[0].from === 'engine', `"${words}" was not found`);
		const from = d.got.length;
		// Far enough in that the model, which repeats the start, doesn't say it.
		await d.turn('PROBE:shell:printf %0400d%s%s 0 wal rus > w.txt; cat w.txt', (ask) =>
			decide(ask, 'allow_once')
		);
		must(JSON.stringify(d.got.slice(from)).includes('walrus'), 'the command printed nothing');
		must((await search('walrus')).found.length === 0, 'found in the output of a command');
		return `"${words}"`;
	});
	await check('a deleted conversation is gone, and its files', async () => {
		const other: string = (await create()).id;
		await attach(other, 'a.txt', 'a');
		const o = await Device.open(other);
		await o.turn('PROBE:text AARDVARK');
		await rpc('session_rename', { sessionId: other, title: 'Aardvark plans' });
		const before = await search('aardvark');
		must(before.titles.length === 1 && before.found.length === 1, JSON.stringify(before));
		await rpc('session_delete', { sessionId: other });
		const after = await search('aardvark');
		must(after.titles.length + after.found.length === 0, JSON.stringify(after));
		// Nor by the engine's own record of it.
		const runs: Json[] = await rpc('chi_list', { limit: 200 });
		must(!runs.some((r) => /aardvark/i.test(r.brief ?? '')), JSON.stringify(runs));
		if (engine.id === 'claude-code') {
			// Until the person goes on with that record themselves.
			const projects = join(home, '.claude/projects');
			const record = readdirSync(projects, { recursive: true })
				.map(String)
				.find(
					(f) =>
						f.endsWith('.jsonl') && readFileSync(join(projects, f), 'utf8').includes('AARDVARK')
				);
			must(record, 'Claude kept no record of it');
			await sleep(6000);
			const env = { PATH: process.env.PATH ?? '', HOME: home, ...engine.env };
			const claude = Bun.spawn(
				['claude', '--resume', basename(record, '.jsonl'), '-p', 'PROBE:text again'],
				{ cwd: work, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }
			);
			const code = await claude.exited;
			must(code === 0, `resuming it by hand: ${code}, ${await new Response(claude.stderr).text()}`);
			const now: Json[] = await rpc('chi_list', { limit: 200 });
			must(
				now.some((r) => /aardvark/i.test(r.brief ?? '')),
				'used again, but still hidden'
			);
		}
		const gone = await rpc('session_get', { sessionId: other }).then(
			() => 'still there',
			(e) => String(e)
		);
		must(gone.includes('not_found'), gone);
		must(engines().length === 1, `engines: ${engines()}`);
		const left = ['chi-cache', 'session-files']
			.flatMap((f) => readdirSync(join(data, f)))
			.filter((f) => f.startsWith(other));
		must(left.length === 0, `left: ${left}`);
		return undefined;
	});
	await check('a server told to stop ends the turn and leaves no engine', async () => {
		const at = Date.now();
		const from = d.prompt('PROBE:slow');
		await d.until('text', from, (m) => m.event?.sessionUpdate === 'agent_message_chunk');
		server.kill('SIGTERM');
		const code = await Promise.race([server.exited, sleep(15_000).then(() => 'still running')]);
		must(code !== 'still running', 'it did not stop');
		must(engines().length === 0, `left running: ${engines()}`);
		return `exit ${code}, in ${Date.now() - at} ms`;
	});
	await check('an idle timeout waits for an open ask, and only for that', async () => {
		server = await start('--idle-timeout', '2');
		d = await Device.open(id, { epoch, after_seq: d.seqs().at(-1) });
		const ask = await d.event('ask_opened', d.prompt('PROBE:shell:touch late.txt'));
		d.ws.close();
		// No request may be made here: that would count as activity.
		await sleep(6000);
		must(server.exitCode === null, 'it shut down with an approval open');
		await decide(ask, 'allow_once');
		const code = await Promise.race([server.exited, sleep(15_000).then(() => 'still running')]);
		must(existsSync(join(work, 'late.txt')), 'the approved command did not run');
		must(code === 0, `after the turn: ${code}`);
		return 'held for 6 s with a 2 s timeout, then shut down';
	});
} finally {
	if (server.exitCode === null) server.kill();
	await server.exited;
	model.stop();
}
if (failed) console.log(`\nThe server's output: ${root}/server.log`);
else rmSync(root, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
