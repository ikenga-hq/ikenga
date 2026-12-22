// Shared plumbing: a sealed sandbox per engine, and a line-JSON child process
// that records everything it says.

import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Json = any;
export interface Line {
	/** `gate`: what Codex's hook was told, beside the wire. */
	dir: 'in' | 'out' | 'gate';
	msg: Json;
}

export interface Sandbox {
	root: string;
	home: string;
	cwd: string;
	env: Record<string, string>;
}

/** A throwaway home and project. The child gets only this environment, so no
 *  credential or proxy setting from the caller can reach an engine. */
export function sandbox(name: string, extra: Record<string, string> = {}): Sandbox {
	const root = realpathSync(
		mkdtempSync(join(process.env.ENGINE_PROBE_TMP ?? tmpdir(), `probe-${name}-`))
	);
	const home = join(root, 'home');
	const cwd = join(root, 'project');
	mkdirSync(home);
	mkdirSync(cwd);
	return {
		root,
		home,
		cwd,
		env: { PATH: process.env.PATH ?? '', HOME: home, LANG: 'C.UTF-8', TERM: 'dumb', ...extra },
	};
}

/** Engines still running, so that an interrupted probe leaves none behind. */
export const live = new Set<{ kill(signal?: NodeJS.Signals): void }>();
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
	process.on(sig, () => {
		for (const p of live) p.kill('SIGKILL');
		process.exit(130);
	});
}

export class Wire {
	readonly log: Line[] = [];
	stderr = '';
	private readonly proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>;
	private waiters = new Set<() => void>();
	private closed = false;

	constructor(argv: string[], box: Sandbox) {
		const proc = Bun.spawn(argv, {
			cwd: box.cwd,
			env: box.env,
			stdin: 'pipe',
			stdout: 'pipe',
			stderr: 'pipe',
		});
		this.proc = proc;
		live.add(proc);
		void proc.exited.then(() => live.delete(proc));
		void this.read();
		void (async () => {
			const dec = new TextDecoder();
			for await (const c of proc.stderr) this.stderr += dec.decode(c, { stream: true });
		})();
	}

	private async read() {
		const dec = new TextDecoder();
		let buf = '';
		for await (const c of this.proc.stdout) {
			buf += dec.decode(c, { stream: true });
			let i = buf.indexOf('\n');
			while (i >= 0) {
				const line = buf.slice(0, i).trim();
				buf = buf.slice(i + 1);
				i = buf.indexOf('\n');
				if (!line) continue;
				let msg: Json;
				try {
					msg = JSON.parse(line);
				} catch {
					msg = { unparsed: line };
				}
				this.log.push({ dir: 'out', msg });
			}
			for (const w of [...this.waiters]) w();
		}
		this.closed = true;
		for (const w of [...this.waiters]) w();
	}

	send(msg: Json) {
		this.log.push({ dir: 'in', msg });
		this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
		void this.proc.stdin.flush();
	}

	mark(): number {
		return this.log.length;
	}

	/** Everything the engine said since `from`. */
	since(from: number): Json[] {
		return this.log
			.slice(from)
			.filter((l) => l.dir === 'out')
			.map((l) => l.msg);
	}

	/** The first engine message after `from` that matches, or a clear error. */
	async until(what: string, from: number, test: (m: Json) => boolean, ms = 25_000): Promise<Json> {
		const deadline = Date.now() + ms;
		for (;;) {
			const hit = this.since(from).find(test);
			if (hit) return hit;
			const left = deadline - Date.now();
			if (this.closed || left <= 0) {
				const tail = this.since(from)
					.slice(-3)
					.map((m) => JSON.stringify(m).slice(0, 300));
				throw new Error(
					`${this.closed ? 'engine exited' : 'timed out'} waiting for ${what}; last: ${tail.join(' | ') || 'nothing'}; stderr: ${this.stderr.slice(-300)}`
				);
			}
			await new Promise<void>((resolve) => {
				const done = () => {
					clearTimeout(t);
					this.waiters.delete(done);
					resolve();
				};
				const t = setTimeout(done, left);
				this.waiters.add(done);
			});
		}
	}

	async kill() {
		this.proc.kill('SIGTERM');
		const t = setTimeout(() => this.proc.kill('SIGKILL'), 3_000);
		await this.proc.exited;
		clearTimeout(t);
	}
}

/** JSON-RPC over a Wire (ACP and the Codex app-server). */
export class Rpc {
	private next = 1;
	constructor(
		readonly wire: Wire,
		private readonly version: Json = { jsonrpc: '2.0' }
	) {}
	start(method: string, params: Json): number {
		const id = this.next++;
		this.wire.send({ ...this.version, id, method, params });
		return id;
	}
	async wait(id: number, from: number, ms?: number): Promise<Json> {
		const m = await this.wire.until(`reply ${id}`, from, (x) => x.id === id && !x.method, ms);
		if (m.error) throw new Error(`error reply: ${JSON.stringify(m.error).slice(0, 300)}`);
		return m.result;
	}
	async call(method: string, params: Json, ms?: number): Promise<Json> {
		const from = this.wire.mark();
		return this.wait(this.start(method, params), from, ms);
	}
	notify(method: string, params: Json) {
		this.wire.send({ ...this.version, method, params });
	}
	reply(id: Json, result: Json) {
		this.wire.send({ ...this.version, id, result });
	}
}

export type Check = { name: string; ok: boolean; note: string };

/** Run named checks in order; one failure doesn't stop the next. */
export async function checks(
	engine: string,
	list: Array<[string, () => Promise<string>]>
): Promise<Check[]> {
	const out: Check[] = [];
	for (const [name, run] of list) {
		let c: Check;
		try {
			c = { name, ok: true, note: await run() };
		} catch (e) {
			c = { name, ok: false, note: e instanceof Error ? e.message : String(e) };
		}
		out.push(c);
		console.error(`${c.ok ? 'PASS' : 'FAIL'}  ${engine}  ${c.name}: ${c.note}`);
	}
	return out;
}

export function must(cond: unknown, why: string): asserts cond {
	if (!cond) throw new Error(why);
}
