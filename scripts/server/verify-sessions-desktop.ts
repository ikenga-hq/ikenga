#!/usr/bin/env bun
// Conversations in the desktop app, end to end (docs/chat/spec.md §6): the
// real app in a virtual display, the app's own client in its webview, and the
// real `claude`, `opencode` or `codex` against the engine probe's scripted model. Throwaway home; no
// account, no network, no cost. Linux only; needs Xvfb and dbus-run-session.
//
//   cargo build --bin ikenga-desktop      (in src-tauri)
//   bun run scripts/server/verify-sessions-desktop.ts [path/to/ikenga-desktop] [claude|opencode|codex] [only]
//
// `only` runs the checks whose names start with it, such as Terminal.
//
// Takes port 1420, where a debug build looks for its page.

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startMockModel } from '../engine-probe/mock-model';
import { sessionEngine } from './session-engine';
import { terminalChecks } from './session-terminal';

type Json = any;
const bin = resolve(process.argv[2] ?? 'src-tauri/target/debug/ikenga-desktop');
if (!existsSync(bin)) throw new Error(`${bin} is not built`);
const setUp = sessionEngine(process.argv[3]);
const only = process.argv[4] ?? '';
for (const need of ['Xvfb', 'xvfb-run', 'dbus-run-session'])
	if (!Bun.which(need)) throw new Error(`${need} is not on PATH`);

const root = mkdtempSync(join(tmpdir(), 'ikenga-desktop-sessions-'));
const [home, work] = ['home', 'home/work'].map((d) => join(root, d));
for (const d of [home, work]) mkdirSync(d, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const model = startMockModel();
const engine = setUp({ home, work, modelUrl: model.url });

// ─── the page: the app's own modules, told what to do from here ─────────────

const PAGE = `
import * as cmd from '@/lib/tauri-cmd';
import { ChatWebSocketClient } from '@/lib/transport/chat-client';
import * as files from '@/conversation/session-files';
const got = [];
const until = async (what, pred, from = 0) => {
	for (let i = 0; i < 750; i++) {
		const hit = got.slice(from).find(pred);
		if (hit) return hit;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error('no ' + what + '; last: ' + JSON.stringify(got.slice(-4)));
};
const follow = (id) => {
	const c = new ChatWebSocketClient(id, (m) => got.push(m), (s) => got.push({ status: s.state }));
	c.connect();
	return c;
};
const ev = (type) => (m) => m.event?.type === type;
const said = (from) => got.slice(from)
	.filter((m) => m.event?.sessionUpdate === 'agent_message_chunk')
	.map((m) => m.event.content.text).join('');
Object.assign(window, { cmd, files, got, until, follow, ev, said });
const report = (r) => fetch('/result', { method: 'POST', body: JSON.stringify(r) });
for (;;) {
	const step = await fetch('/next?window=' + (new URLSearchParams(location.search).get('window') ?? 'main')).then((r) => (r.status === 200 ? r.text() : null)).catch(() => null);
	if (step === null) { await new Promise((r) => setTimeout(r, 100)); continue; }
	try {
		const run = new Function('return (async () => {' + step + '})()');
		await report({ ok: (await run()) ?? null });
	} catch (e) {
		await report({ error: String(e?.message ?? e) });
	}
}
`;
const entry = resolve(import.meta.dir, `../../src/verify-sessions-page-${process.pid}.ts`);
await Bun.write(entry, PAGE);
const built = await Bun.build({ entrypoints: [entry], target: 'browser' }).finally(() =>
	Bun.file(entry).delete()
);
if (!built.success) throw new AggregateError(built.logs, 'the page did not build');
const script = await built.outputs[0]!.text();

let next: { step: string; window: string } | null = null;
let answered: ((r: Json) => void) | null = null;
let loads = 0;
const page = Bun.serve({
	port: 1420,
	hostname: 'localhost',
	async fetch(req) {
		const { pathname, searchParams } = new URL(req.url);
		if (pathname === '/page.js')
			return new Response(script, { headers: { 'content-type': 'text/javascript' } });
		if (pathname === '/next') {
			if (next === null || next.window !== searchParams.get('window'))
				return new Response(null, { status: 204 });
			const { step } = next;
			next = null;
			return new Response(step);
		}
		if (pathname === '/result') {
			answered?.(await req.json());
			return new Response();
		}
		if (pathname !== '/') return new Response(null, { status: 404 });
		loads++;
		return new Response('<!doctype html><script type="module" src="/page.js"></script>', {
			headers: { 'content-type': 'text/html' },
		});
	},
});

/** Run `step` in one of the app's windows and give back what it returns. */
async function inPage(step: string, ms = 30_000, window = 'main'): Promise<Json> {
	const result = new Promise<Json>((res) => {
		answered = res;
	});
	next = { step, window };
	const r = await Promise.race([result, sleep(ms).then(() => ({ error: 'the page is silent' }))]);
	if (r.error) throw new Error(r.error);
	return r.ok;
}

// ─── the app ────────────────────────────────────────────────────────────────

const log = openSync(join(root, 'app.log'), 'a');
const env: Record<string, string> = {
	PATH: process.env.PATH ?? '',
	HOME: home,
	XDG_RUNTIME_DIR: root,
	...engine.env,
	WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS: '1',
	WEBKIT_DISABLE_COMPOSITING_MODE: '1',
	LIBGL_ALWAYS_SOFTWARE: '1',
};
const processes = (mark: string) =>
	readdirSync('/proc').filter((pid) => {
		try {
			const read = (f: string) => readFileSync(`/proc/${pid}/${f}`, 'utf8');
			return read('cmdline').includes(mark) && read('environ').includes(`HOME=${home}\0`);
		} catch {
			return false;
		}
	});
const engines = () => processes(engine.mark);
const app = () =>
	processes(bin).filter((pid) => readFileSync(`/proc/${pid}/cmdline`, 'utf8') === `${bin}\0`);

async function start() {
	const before = loads;
	const p = Bun.spawn(['xvfb-run', '-a', 'dbus-run-session', '--', bin], {
		env,
		cwd: work,
		stdout: log,
		stderr: log,
	});
	for (let i = 0; i < 300 && loads === before; i++) {
		if (p.exitCode !== null) throw new Error('the app did not start');
		await sleep(100);
	}
	return p;
}

function must(ok: unknown, why: unknown): asserts ok {
	if (!ok) throw new Error(typeof why === 'string' ? why : JSON.stringify(why));
}
let failed = false;
async function check(name: string, run: () => Promise<string>) {
	if (!name.startsWith(only)) return;
	if (failed) return console.log(`SKIP  ${name}`);
	try {
		console.log(`PASS  ${name}  ${await run()}`);
	} catch (e) {
		failed = true;
		console.log(`FAIL  ${name}  ${e instanceof Error ? e.message : e}`);
	}
}

let running = await start();
let id = '';
try {
	await check('is off until switched on', async () => {
		const why = await inPage(`return cmd.sessionCreate({}).then(() => 'made', String)`);
		must(why.includes('session_create: disabled:'), why);
		await inPage(
			`await cmd.invoke('settings_write_field', { scope: 'personal', field: 'workspace.conversations', value: true })`
		);
		id = (
			await inPage(
				`return cmd.sessionCreate({ engineId: '${engine.id}', cwd: ${JSON.stringify(work)} })`
			)
		).id;
		return id;
	});
	await check('streams a reply over the channel', async () => {
		const said = await inPage(`
			window.chat = follow('${id}');
			await until('hello', (m) => m.type === 'hello');
			chat.sendPrompt('PROBE:text');
			await until('the end', ev('turn_ended'));
			return said(0);`);
		must(said === 'Hello from the scripted model.', said);
		return said;
	});
	await check('permission_decide reaches the conversation', async () => {
		const by = await inPage(`
			const from = got.length;
			chat.sendPrompt('PROBE:shell:touch allowed.txt');
			const { event } = await until('an ask', ev('ask_opened'), from);
			await cmd.invoke('permission_decide', { notificationId: event.notification_id, decision: 'allow_once' });
			await until('the end', ev('turn_ended'), from);
			return (await until('the answer', ev('ask_resolved'), from)).event;`);
		must(existsSync(join(work, 'allowed.txt')), 'it did not run');
		must(by.outcome === 'allowed' && by.by.via === 'operator', by);
		return `by ${by.by.name}`;
	});
	await check('an approval can be answered from the daemon a phone talks to', async () => {
		const file = join(home, '.local/share/app.ikenga/daemon/daemon.json');
		if (!existsSync(file)) return 'NOT CHECKED: the app found no ikenga-server (build it first)';
		const { port, token } = JSON.parse(readFileSync(file, 'utf8'));
		const daemon = async (cmd: string, args: Json): Promise<Json> => {
			const r = await fetch(`http://127.0.0.1:${port}/api/rpc`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
				body: JSON.stringify({ cmd, args }),
			});
			const body: Json = await r.json();
			must(body.ok, body);
			return body.data;
		};
		/** The daemon's copies of this conversation's approvals, still open. */
		const open = async () =>
			(await daemon('notifications_list', { kinds: ['permission'] })).filter(
				(n: Json) =>
					n.dedupeKey?.startsWith(`permission:relay:permission:session:${id}:`) &&
					n.resolvedAt == null
			);
		const settle = async (count: number) => {
			for (let i = 0; i < 100 && (await open()).length !== count; i++) await sleep(100);
			const rows = await open();
			must(rows.length === count, { expected: count, rows });
			return rows;
		};
		const ask = (command: string) =>
			inPage(`
				window.from = got.length;
				chat.sendPrompt('PROBE:shell:${command}');
				return (await until('an ask', ev('ask_opened'), from)).event;`);
		const ended = `return (await until('the end', ev('turn_ended'), from)).event.reason;`;
		await ask('touch relayed.txt');
		const [row] = await settle(1);
		await daemon('permission_decide', { notificationId: row.id, decision: 'allow_once' });
		await inPage(ended);
		must(existsSync(join(work, 'relayed.txt')), 'the answer did not reach the engine');
		const { notification_id } = await ask('touch here.txt');
		await settle(1);
		await inPage(
			`await cmd.invoke('permission_decide', { notificationId: ${notification_id}, decision: 'deny' }); ${ended}`
		);
		await settle(0);
		return 'and one answered here leaves it';
	});
	await check('attaches a large picture, sends it, and reads it back', async () => {
		const bytes = 6 * 1024 * 1024;
		const r = await inPage(`
			const data = new Uint8Array(${bytes});
			data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
			data[data.length - 1] = 7;
			const file = await files.uploadAttachment('${id}', new File([data], 'big.png'));
			const back = new Uint8Array(await (await files.readSessionFile('${id}', file)).arrayBuffer());
			const from = got.length;
			chat.sendPrompt('PROBE:text', [file.attachmentId]);
			await until('the end', ev('turn_ended'), from);
			const sent = (await until('the message', ev('user_message'), from)).event;
			return { file, size: back.length, last: back.at(-1), sent: sent.content[0].id };`);
		must(r.size === bytes && r.last === 7 && r.file.mime === 'image/png', r);
		must(r.sent === r.file.attachmentId, r);
		return `${bytes} bytes`;
	});
	await check('a reloaded page is let go, and picks up what it missed', async () => {
		const before = loads;
		await inPage(`
			const from = got.length;
			chat.sendPrompt('PROBE:shell:sleep 2; touch alone.txt');
			const { event } = await until('an ask', ev('ask_opened'), from);
			await cmd.invoke('permission_decide', { notificationId: event.notification_id, decision: 'allow_once' });
			setTimeout(() => location.reload(), 50);`);
		for (let i = 0; i < 100 && loads === before; i++) await sleep(100);
		const r = await inPage(`
			for (let i = 0; i < 100 && (await cmd.sessionGet('${id}')).state !== 'idle'; i++)
				await new Promise((r) => setTimeout(r, 100));
			const told = await cmd.invoke('notifications_list', {});
			window.chat = follow('${id}');
			const { last_seq } = await until('hello', (m) => m.type === 'hello');
			await until('the last event', (m) => m.seq === last_seq);
			return { told, seqs: got.filter((m) => m.type === 'event').map((m) => m.seq) };`);
		must(existsSync(join(work, 'alone.txt')), 'the turn did not finish');
		must(
			r.seqs.every((s: number, i: number) => s === i + 1),
			r.seqs
		);
		// Only when nobody was watching: so the old page's place was given up.
		must(
			r.told.some((n: Json) => n.dedupeKey?.startsWith(`run:${id}:`)),
			r.told.map((n: Json) => n.dedupeKey)
		);
		return `${r.seqs.length} events, and a notification that it finished`;
	});
	await check('a popped-out window follows, and lets go when it closes', async () => {
		const out = 'detached-1';
		await inPage(`
			chat.disconnect();
			await cmd.invoke('window_spawn', { descriptor: { label: '${out}', kind: 'single-surface', surface_set: [], project_id: null, layout_key: '${out}' } });`);
		const step = `
			window.chat = follow('${id}');
			await until('hello', (m) => m.type === 'hello');
			const from = got.length;
			chat.sendPrompt('PROBE:shell:sleep 2; touch popped.txt');
			const { event } = await until('an ask', ev('ask_opened'), from);
			await cmd.invoke('permission_decide', { notificationId: event.notification_id, decision: 'allow_once' });
			return (await cmd.sessionList({})).length;`;
		must((await inPage(step, 30_000, out)) === 1, 'the list is wrong there');
		const told = await inPage(`
			const count = async () => (await cmd.invoke('notifications_list', {}))
				.filter((n) => n.dedupeKey?.startsWith('run:${id}:'))
				.reduce((sum, n) => sum + n.count, 0); // unread ones are folded together
			const before = await count();
			await cmd.invoke('window_close', { label: '${out}' });
			for (let i = 0; i < 100 && (await cmd.sessionGet('${id}')).state !== 'idle'; i++)
				await new Promise((r) => setTimeout(r, 100));
			await new Promise((r) => setTimeout(r, 300));
			window.chat = follow('${id}');
			await until('hello', (m) => m.type === 'hello', got.length);
			return { before, after: await count() };`);
		must(existsSync(join(work, 'popped.txt')), 'the turn did not finish');
		// As above: a notification only comes when nobody was watching.
		must(told.after === told.before + 1, told);
		return 'the turn went on, and its end was announced';
	});
	if (only) {
		await inPage(
			`await cmd.invoke('settings_write_field', { scope: 'personal', field: 'workspace.conversations', value: true })`
		);
	}
	const json = JSON.stringify;
	/** Follow `s` for one step, past its history, and send `text`. */
	const sent = (s: string, text: string, then: string) =>
		inPage(`
			const start = got.length;
			const c = follow(${json(s)});
			try {
				const hello = await until('hello', (m) => m.type === 'hello', start);
				if (hello.last_seq) await until('the history', (m) => m.seq === hello.last_seq, start);
				const from = got.length;
				c.sendPrompt(${json(text)});
				${then}
			} finally { c.disconnect(); }`);
	const crash = async () => {
		for (const pid of app()) process.kill(Number(pid), 'SIGKILL');
		await running.exited;
		running = await start();
	};
	await terminalChecks(
		check,
		{
			create: async (cwd) =>
				(await inPage(`return cmd.sessionCreate(${json({ engineId: engine.id, cwd })})`)).id,
			turn: (s, text) =>
				sent(s, text, `await until('the end', ev('turn_ended'), from); return said(from);`),
			refused: async (s, text) =>
				(await sent(s, text, `return await until('an answer', (m) => m.re === 'prompt', from);`))
					.code,
			call: (cmd, args) => inPage(`return cmd.invoke(${json(cmd)}, ${json(args)})`),
			type: (pty, data) => inPage(`await cmd.ptyWrite(${json(pty)}, ${json(data)})`),
			crash,
		},
		{ engine, work, env, asked: model.requests }
	);
	await check('quitting ends the engine in a terminal too, and says so', async () => {
		const s: string = await inPage(
			`return cmd.sessionCreate(${json({ engineId: engine.id, cwd: work })}).then((r) => r.id)`
		);
		await sent(s, 'PROBE:text', `await until('the end', ev('turn_ended'), from);`);
		await inPage(`await cmd.sessionOpenTerminal('${s}')`);
		await sleep(1500);
		must(processes(engine.resume).length > 0, 'no engine in the terminal');
		inPage(`await cmd.invoke('plugin:process|exit', { code: 0 })`, 1000).catch(() => {});
		await Promise.race([running.exited, sleep(20_000)]);
		must(running.exitCode !== null, 'it did not quit');
		must(processes(engine.resume).length === 0, `left: ${processes(engine.resume)}`);
		running = await start();
		const { events } = await inPage(`return cmd.sessionEvents('${s}')`);
		const last = events.at(-1).event;
		must(last.type === 'terminal_closed' && last.reason === 'lost', last);
		await inPage(`await cmd.sessionDelete('${s}')`);
		return last.message;
	});
	// The app has started again since: follow the first conversation anew.
	if (!only) {
		await inPage(`
			window.chat = follow('${id}');
			await until('hello', (m) => m.type === 'hello' && m.session.id === '${id}');`);
	}
	await check('quitting mid-turn ends the turn and leaves no engine', async () => {
		await inPage(`
			const from = got.length;
			chat.sendPrompt('PROBE:slow');
			await until('text', (m) => m.event?.sessionUpdate === 'agent_message_chunk', from);`);
		must(engines().length > 0, 'no engine to stop');
		inPage(`await cmd.invoke('plugin:process|exit', { code: 0 })`, 1000).catch(() => {});
		const t = Date.now();
		await Promise.race([running.exited, sleep(20_000)]);
		must(running.exitCode !== null, 'it did not quit');
		must(engines().length === 0, `left running: ${engines()}`);
		// Recorded by the quit itself, not by the next start.
		const db = new Database(join(home, '.local/share/app.ikenga/ikenga.db'), { readonly: true });
		const row: Json = db
			.query('SELECT live_state, engine_pid FROM chi_cache WHERE run_id = ?')
			.get(id);
		db.close();
		must(row.live_state === 'interrupted' && row.engine_pid === null, row);
		return `${Date.now() - t} ms`;
	});
	await check('a crash mid-turn is put right at the next start', async () => {
		running = await start();
		const first = await inPage(`return cmd.sessionGet('${id}')`);
		must(first.state === 'interrupted', first);
		await inPage(`
			window.chat = follow('${id}');
			await until('hello', (m) => m.type === 'hello');
			const from = got.length;
			chat.sendPrompt('PROBE:recall');
			await until('the reply', (m) => ev('turn_ended')(m) && m.event.reason === 'end_turn', from + 1);
			chat.sendPrompt('PROBE:shell:touch never.txt');
			await until('an ask', (m) => ev('ask_opened')(m), got.length);`);
		for (const pid of app()) process.kill(Number(pid), 'SIGKILL');
		await running.exited;
		running = await start();
		const r = await inPage(`
			const session = await cmd.sessionGet('${id}');
			await new Promise((r) => setTimeout(r, 500));
			const rows = await cmd.invoke('notifications_list', { kinds: ['permission'] });
			return { state: session.state, open: rows.filter((n) => n.resolvedAt == null).length };`);
		must(r.state === 'interrupted' && r.open === 0, r);
		must(engines().length === 0, `left running: ${engines()}`);
		return 'interrupted, its approval closed, its engine ended';
	});
	await check('a deleted conversation is gone for the page that follows it', async () => {
		const why = await inPage(`
			window.chat = follow('${id}');
			await until('hello', (m) => m.type === 'hello');
			await cmd.sessionDelete('${id}');
			await until('not_found', (m) => m.code === 'not_found');
			await until('giving up', (m) => m.status === 'disconnected');
			return cmd.sessionList({}).then((l) => l.length);`);
		must(why === 0, why);
		return 'it stops asking';
	});
} finally {
	// The display ends by itself once the app has.
	for (const pid of [...app(), ...processes('ikenga-server')]) process.kill(Number(pid), 'SIGKILL');
	await Promise.race([running.exited, sleep(5000)]);
	running.kill();
	page.stop(true);
	model.stop();
}
if (failed) console.log(`\nThe app's output: ${root}/app.log`);
process.exit(failed ? 1 : 0);
