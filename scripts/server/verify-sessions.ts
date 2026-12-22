#!/usr/bin/env bun
// Conversations end to end (docs/chat/spec.md §11): a real `ikenga-server`
// running the real `claude` CLI, against the engine probe's scripted model.
// Throwaway home and data folder; no account, no network, no cost.
//
//   cargo build -p ikenga-server          (in src-tauri)
//   bun run scripts/server/verify-sessions.ts [path/to/ikenga-server]
//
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
import { join, resolve } from 'node:path';
import { CODEWORD, startMockModel } from '../engine-probe/mock-model';

type Json = any;
const bin = resolve(process.argv[2] ?? 'src-tauri/target/debug/ikenga-server');
if (!existsSync(bin)) throw new Error(`${bin} is not built`);
if (!Bun.which('claude')) throw new Error('claude is not on PATH');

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
const BASE = `http://127.0.0.1:${port}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const env: Record<string, string> = {
	PATH: process.env.PATH ?? '',
	HOME: home,
	IKENGA_AUTH_TOKEN: TOKEN,
	ANTHROPIC_BASE_URL: model.url,
	ANTHROPIC_API_KEY: 'probe',
	ANTHROPIC_MODEL: 'probe',
	ANTHROPIC_SMALL_FAST_MODEL: 'probe',
	CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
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
	prompt(text: string) {
		const from = this.got.length;
		const content = [{ type: 'text', text }];
		this.send({ type: 'prompt', client_id: crypto.randomUUID(), content });
		return from;
	}
	/** Send, optionally act on what it asks, and wait for the end. */
	async turn(text: string, onAsk?: (ask: Json) => unknown) {
		const from = this.prompt(text);
		if (onAsk) {
			const isAsk = (m: Json) => /^(ask|question)_opened$/.test(m.event?.type);
			await onAsk((await this.until('an ask', from, isAsk)).event);
		}
		const end = await this.event('turn_ended', from);
		await this.until('idle', from, (m) => m.type === 'state' && m.session.state === 'idle');
		return { end, said: said(this.got.slice(from)) };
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
						readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('stream-json')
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
	if (failed) return console.log(`SKIP  ${name}`);
	try {
		console.log(`PASS  ${name}  ${(await run()) ?? ''}`);
	} catch (e) {
		failed = true;
		console.log(`FAIL  ${name}  ${e instanceof Error ? e.message : e}`);
	}
}

let server = await start();
try {
	await rpc('settings_write_field', {
		scope: 'personal',
		field: 'workspace.conversations',
		value: true,
	});
	const id: string = (await rpc('session_create', { cwd: work })).id;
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
			{ type: 'set_model', model: 'probe-two' },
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
		must(row.model === 'probe-two' && row.mode === 'default', JSON.stringify(notes));
		const from = d.got.length;
		d.send({ type: 'set_model', model: 'no-such-model' });
		await d.until('a refusal', from, (m) => m.event?.code === 'model_refused');
		await d.turn('PROBE:text');
		const { model } = await rpc('session_get', { sessionId: id });
		must(model === 'probe-two', `kept a refused model: ${model}`);
		return 'and drops a model Claude refuses';
	});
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
		return 'SIGKILL, restart, --resume; the queue was held, then followed';
	});
	await check('a server told to stop ends the turn and leaves no engine', async () => {
		const from = d.prompt('PROBE:slow');
		await d.until('text', from, (m) => m.event?.sessionUpdate === 'agent_message_chunk');
		server.kill('SIGTERM');
		const code = await Promise.race([server.exited, sleep(15_000).then(() => 'still running')]);
		must(code !== 'still running', 'it did not stop');
		must(engines().length === 0, `left running: ${engines()}`);
		return `exit ${code}`;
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
