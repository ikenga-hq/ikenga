#!/usr/bin/env bun
// Engine probe (docs/chat/spec.md §11 step 1): drive each real engine CLI
// through a whole conversation against a scripted model on this machine. No
// account, no network and no cost. Each engine gets a throwaway home, so it
// never sees the caller's settings or credentials.
//
//   bun run scripts/engine-probe/run.ts [--engine=claude,opencode-acp,opencode-http,codex]
//                                       [--hold=35] [--record=<dir>] [--json]
//
// Exit 1 if any check fails; an engine that isn't installed is skipped.
// CLIs come from PATH, or CLAUDE_BIN / OPENCODE_BIN / CODEX_BIN.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { probeClaude } from './claude';
import { probeCodex } from './codex';
import { startMockModel } from './mock-model';
import { probeOpencode } from './opencode';
import { probeOpencodeHttp } from './opencode-http';

const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const ENGINES = {
	claude: { bin: 'claude', probe: probeClaude },
	'opencode-acp': { bin: 'opencode', probe: probeOpencode },
	'opencode-http': { bin: 'opencode', probe: probeOpencodeHttp },
	codex: { bin: 'codex', probe: probeCodex },
};
const wanted = (arg('engine')?.split(',') ?? Object.keys(ENGINES)) as Array<keyof typeof ENGINES>;
const holdMs = Number(arg('hold') ?? 35) * 1000;
const record = arg('record');

/** Recordings are checked in, so drop this machine's paths and ports. */
const tidy = (line: string) =>
	line
		.replace(/[^"\s]*\/probe-[a-z-]+-[A-Za-z0-9]{6}(?=\/|"|\s)/g, '/probe')
		.replace(/projects\/-[^/"]+/g, 'projects/-probe-project')
		.replace(/cc-socks\/\d+/g, 'cc-socks/0')
		.replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:0');

const results = await Promise.all(
	wanted.map(async (engine) => {
		const { bin: cli, probe } = ENGINES[engine];
		const bin = process.env[`${cli.toUpperCase()}_BIN`] ?? Bun.which(cli);
		if (!bin) {
			console.error(`SKIP  ${engine}  not installed`);
			return { engine, version: null, checks: [] };
		}
		const version = (
			await new Response(
				Bun.spawn([bin, '--version'], { stdout: 'pipe', stderr: 'ignore' }).stdout
			).text()
		).trim();
		const model = startMockModel();
		try {
			const { checks, log } = await probe(bin, model, holdMs);
			if (record) {
				mkdirSync(record, { recursive: true });
				writeFileSync(
					join(record, `${engine}.ndjson`),
					`${log.map((l) => tidy(JSON.stringify(l))).join('\n')}\n`
				);
			}
			return { engine, version, checks };
		} catch (e) {
			console.error(`FAIL  ${engine}  starts: ${e}`);
			return { engine, version, checks: [{ name: 'starts', ok: false, note: String(e) }] };
		} finally {
			model.stop();
		}
	})
);

// Each check already went to stderr as it finished.
if (process.argv.includes('--json')) console.log(JSON.stringify(results, null, 2));
else console.log(results.map((r) => `${r.engine}: ${r.version ?? 'not installed'}`).join('\n'));
process.exit(results.some((r) => r.checks.some((c) => !c.ok)) ? 1 : 0);
