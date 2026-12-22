// A conversation that moves to a terminal and back (docs/chat/spec.md §8),
// with the real engine in both places. `verify-sessions.ts` and
// `verify-sessions-desktop.ts` run the same checks on their own host.
//
// All the while it watches the processes themselves: the host's engine and
// the one in the terminal must never both have the conversation.

import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { CODEWORD, type ModelRequest } from '../engine-probe/mock-model';
import type { SessionEngine } from './session-engine';

type Json = any;

export interface Host {
	create(cwd: string): Promise<string>;
	/** Send, wait for the end, and give back what was said. */
	turn(id: string, text: string): Promise<string>;
	/** The code a message is refused with. */
	refused(id: string, text: string): Promise<string>;
	/** Any `session_*` command; a refusal is thrown with its code. */
	call(cmd: string, args: Json): Promise<Json>;
	type(ptyId: string, data: string): Promise<unknown>;
	/** Kill it without warning, and start it again. */
	crash(): Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function must(ok: unknown, why: unknown): asserts ok {
	if (!ok) throw new Error(typeof why === 'string' ? why : JSON.stringify(why));
}

export async function terminalChecks(
	check: (name: string, run: () => Promise<string>) => Promise<void>,
	host: Host,
	at: { engine: SessionEngine; work: string; env: Record<string, string>; asked: ModelRequest[] }
) {
	const { engine } = at;
	const work = join(at.work, 'terminal');
	mkdirSync(work, { recursive: true });
	/** Who works in the conversation's folder: here, and in a terminal. */
	const running = () => {
		const found = { here: [] as number[], terminal: [] as number[] };
		for (const pid of readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
			try {
				if (readlinkSync(`/proc/${pid}/cwd`) !== work) continue;
				const line = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
				const args = line.split('\0');
				if (line.includes(engine.mark)) found.here.push(Number(pid));
				else if (args.includes(engine.resume)) found.terminal.push(Number(pid));
			} catch {
				// It has just ended.
			}
		}
		return found;
	};
	let both = '';
	let looked = 0;
	const watch = setInterval(() => {
		const { here, terminal } = running();
		looked++;
		if (here.length && terminal.length) both ||= `here ${here}, in a terminal ${terminal}`;
	}, 15);

	let id = '';
	let external = '';
	const get = () => host.call('session_get', { sessionId: id });
	const settled = async (state: string, ms = 10_000) => {
		for (const end = Date.now() + ms; Date.now() < end; await sleep(50))
			if ((await get()).state === state) return;
		throw new Error(`it is ${(await get()).state}, not ${state}`);
	};
	const open = async () => {
		const t = await host.call('session_open_terminal', { sessionId: id });
		const { here } = running();
		must(here.length === 0, `the host's engine is still there: ${here}`);
		// A process just started still has its parent's command line.
		let { terminal } = running();
		for (let i = 0; i < 100 && !terminal.length; i++, { terminal } = running()) await sleep(20);
		must(terminal.length, 'no engine in the terminal');
		const args = readFileSync(`/proc/${terminal[0]}/cmdline`, 'utf8').split('\0');
		external = args[args.indexOf(engine.resume) + 1];
		must((await get()).controller === 'terminal', await get());
		return t.pty_id as string;
	};
	/** Say something in the engine's own screen. It takes a moment to come
	 *  up, and drops what is typed before that. */
	const say = async (pty: string, text: string) => {
		// As the scripted model reads it.
		const directive = /PROBE:([a-z]+(?::[^\n<"]*)?)/.exec(text)?.[1].trim();
		for (let i = 0; i < 6; i++) {
			await sleep(2000);
			const from = at.asked.length;
			await host.type(pty, `\x15${text}`);
			await sleep(400);
			await host.type(pty, '\r');
			for (let j = 0; j < 40; j++, await sleep(50))
				if (at.asked.slice(from).some((r) => r.directive === directive)) return;
		}
		throw new Error(`the terminal never asked for ${directive}`);
	};
	const refusal = (cmd: string, args: Json) =>
		host.call(cmd, args).then(
			() => 'nothing',
			(e) => String(e)
		);

	try {
		await check(
			'Terminal: a conversation goes there and comes back with what was said',
			async () => {
				id = await host.create(work);
				const none = await refusal('session_open_terminal', { sessionId: id });
				must(none.includes('nothing_to_resume'), none);
				await host.turn(id, 'PROBE:text');
				must((await host.turn(id, 'PROBE:recall')) === 'RECALL no', 'it knows the word already');
				const pty = await open();
				const code = await host.refused(id, 'PROBE:text');
				must(code === 'in_terminal', code);
				const same = await host.call('session_open_terminal', { sessionId: id });
				must(same.pty_id === pty, 'a second terminal');
				await say(pty, `PROBE:text ${CODEWORD}`);
				let note = '';
				if (engine.id === 'opencode') {
					// What the person is warned about before they go.
					await say(pty, 'PROBE:shell:touch unasked.txt');
					await sleep(1000);
					must(existsSync(join(work, 'unasked.txt')), 'it asked, so the warning is wrong');
					note = '; it ran a command there without asking';
				}
				if (engine.id === 'codex') {
					// The person's settings let it do anything. Not from here.
					await say(pty, 'PROBE:shell:cp /etc/hostname unasked.txt');
					await sleep(1500);
					must(!existsSync(join(work, 'unasked.txt')), 'it wrote without asking');
					// But a command they saved a rule for runs, as the person is told.
					await say(pty, 'PROBE:shell:touch by-rule.txt');
					await sleep(1500);
					must(existsSync(join(work, 'by-rule.txt')), 'it asked, so what it says is wrong');
					note = '; it wrote there without asking only by a saved rule';
				}
				await sleep(1000);
				await host.type(pty, '\x15/exit');
				await sleep(600);
				await host.type(pty, '\r');
				await settled('parked');
				const said = await host.turn(id, 'PROBE:recall');
				must(said === 'RECALL yes', said);
				return `${said}${note}`;
			}
		);
		await check('Terminal: ends the engine there only when told to', async () => {
			await open();
			await sleep(1500);
			const no = await refusal('session_take_back', { sessionId: id });
			must(no.includes('terminal_running'), no);
			must(running().terminal.length > 0, 'it was ended without asking');
			const t = Date.now();
			await host.call('session_take_back', { sessionId: id, end: true });
			const ms = Date.now() - t;
			must(running().terminal.length === 0, `left: ${running().terminal}`);
			must((await host.turn(id, 'PROBE:recall')) === 'RECALL yes', 'it forgot');
			return `ended in ${ms} ms`;
		});
		await check('Terminal: leaves it to somebody who resumed it by hand', async () => {
			const bin = engine.id === 'claude-code' ? 'claude' : engine.id;
			// `script` gives it the terminal it wants.
			const hand = Bun.spawn(
				['script', '-qfec', `exec ${bin} ${engine.resume} ${external}`, '/dev/null'],
				{ cwd: work, env: at.env, stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' }
			);
			for (let i = 0; i < 100 && !running().terminal.length; i++) await sleep(50);
			await sleep(500);
			// Nobody can stop that, so it isn't counted against the host.
			both = '';
			const code = await host.refused(id, 'PROBE:text');
			must(code === 'open_elsewhere', code);
			must(running().here.length === 0, 'the host kept its own engine');
			must(running().terminal.length > 0, 'the host ended what was not its own');
			both = '';
			hand.kill('SIGKILL');
			for (const pid of running().terminal) process.kill(pid, 'SIGTERM');
			await hand.exited;
			for (let i = 0; i < 100 && running().terminal.length; i++) await sleep(50);
			must((await host.turn(id, 'PROBE:recall')) === 'RECALL yes', 'it forgot');
			return code;
		});
		await check('Terminal: a crash while it is there loses nothing', async () => {
			await open();
			await sleep(1500);
			await host.crash();
			await settled('parked');
			must(running().terminal.length === 0, `left: ${running().terminal}`);
			must((await host.turn(id, 'PROBE:recall')) === 'RECALL yes', 'it forgot');
			return 'SIGKILL, restart, resume';
		});
		if (engine.id === 'claude-code')
			await check('Terminal: what is known only by its id continues here', async () => {
				const was = id;
				await host.call('session_delete', { sessionId: id });
				const wrong = await refusal('session_continue', { externalId: crypto.randomUUID() });
				must(wrong.includes('not_found'), wrong);
				const row = await host.call('session_continue', { externalId: external });
				must(row.id !== was && row.cwd === work && row.state === 'parked', row);
				id = row.id;
				const again = await host.call('session_continue', { externalId: external });
				must(again.id === id, 'a second conversation');
				must((await host.turn(id, 'PROBE:recall')) === 'RECALL yes', 'it forgot');
				return row.title;
			});
		await check('Terminal: never both at once', async () => {
			must(!both, both);
			await host.call('session_delete', { sessionId: id });
			return `looked ${looked} times`;
		});
	} finally {
		clearInterval(watch);
	}
}
