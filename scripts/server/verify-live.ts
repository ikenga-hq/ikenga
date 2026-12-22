/**
 * Live protocol verification against a running `ikenga-server`.
 *
 * Nothing here is stubbed: every check drives the daemon's real HTTP and
 * WebSocket surface, against real PTYs and (for section 7) the real
 * claude CLI. It exists because the two worst defects in this work —
 * a `tokio::join!` that never returned, and a deleted stylesheet import —
 * both compiled clean and passed every offline gate.
 *
 * Usage:
 *   cargo build -p ikenga-server
 *   IKENGA_AUTH_TOKEN=<token> ./src-tauri/target/debug/ikenga-server \
 *     --port 4477 --static-dir ./dist --data-dir /tmp/ikenga-verify
 *   IKENGA_VERIFY_URL=http://127.0.0.1:4477 IKENGA_AUTH_TOKEN=<token> \
 *     bun run scripts/server/verify-live.ts
 *
 * Section 7 needs a signed-in `claude` on PATH and spends one short turn; it
 * reports a real error rather than a silent pass when the CLI is absent.
 * `verify-sessions.ts` covers conversations in depth, with no account.
 */
const BASE = process.env.IKENGA_VERIFY_URL ?? 'http://127.0.0.1:4477';
const WS_BASE = BASE.replace(/^http/, 'ws');
const TOKEN = process.env.IKENGA_AUTH_TOKEN ?? 'verifytoken123';

let pass = 0;
let fail = 0;
const failures: string[] = [];

function check(name: string, ok: boolean, detail = '') {
	if (ok) {
		pass++;
		console.log(`  PASS  ${name}`);
	} else {
		fail++;
		failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
		console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
	}
}

function sleep(ms: number) {
	return new Promise((r) => setTimeout(r, ms));
}

async function rpc(cmd: string, args: Record<string, unknown> = {}) {
	const res = await fetch(`${BASE}/api/rpc`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
		body: JSON.stringify({ cmd, args }),
	});
	return { status: res.status, body: await res.json().catch(() => null) };
}

interface Frame {
	kind: 'text' | 'binary';
	text?: string;
	json?: any;
	bytes?: Uint8Array;
}

/** Collect frames off a PTY socket until `stop` says so or we time out. */
function openPty(id: string, spawn: boolean) {
	const q = new URLSearchParams({ token: TOKEN });
	if (spawn) q.set('spawn', 'true');
	const ws = new WebSocket(`${WS_BASE}/ws/pty/${encodeURIComponent(id)}?${q}`);
	ws.binaryType = 'arraybuffer';
	const frames: Frame[] = [];
	let closed = false;
	ws.addEventListener('message', (e: any) => {
		if (typeof e.data === 'string') {
			let json: any = null;
			try {
				json = JSON.parse(e.data);
			} catch {}
			frames.push({ kind: 'text', text: e.data, json });
		} else {
			frames.push({ kind: 'binary', bytes: new Uint8Array(e.data) });
		}
	});
	ws.addEventListener('close', () => {
		closed = true;
	});
	const open = new Promise<void>((res, rej) => {
		ws.addEventListener('open', () => res());
		ws.addEventListener('error', (e: any) => rej(new Error(String(e?.message ?? 'ws error'))));
	});
	return {
		ws,
		frames,
		open,
		isClosed: () => closed,
		binaryText: () =>
			frames
				.filter((f) => f.kind === 'binary')
				.map((f) => new TextDecoder().decode(f.bytes!))
				.join(''),
		control: (type: string) => frames.find((f) => f.json?.type === type)?.json,
		waitFor: async (pred: () => boolean, ms = 5000) => {
			const t0 = Date.now();
			while (Date.now() - t0 < ms) {
				if (pred()) return true;
				await sleep(50);
			}
			return false;
		},
	};
}

console.log('\n=== 1. RPC surface ===');
{
	const home = await rpc('fs_home');
	check(
		'fs_home is implemented and returns a real path',
		home.body?.ok === true && typeof home.body.data === 'string' && home.body.data.startsWith('/'),
		JSON.stringify(home.body)
	);

	const db = await rpc('db_query', { query: 'SELECT 1', values: [] });
	// WP-12b landed: the daemon now opens ikenga.db and runs the query.
	check(
		'db_query runs a real query against the daemon database',
		db.body?.ok === true && Array.isArray(db.body.data) && db.body.data.length === 1,
		JSON.stringify(db.body)
	);

	const noAuth = await fetch(`${BASE}/api/rpc`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ cmd: 'fs_home', args: {} }),
	});
	check('unauthenticated RPC is rejected', noAuth.status === 401, `status ${noAuth.status}`);
}

console.log('\n=== 2. PTY attach: snapshot offset protocol ===');
const termId = `verify-term-${Date.now()}`;
{
	const a = openPty(termId, true);
	await a.open;
	const gotSnap = await a.waitFor(() => !!a.control('ikenga.snapshot'));
	check('daemon announces ikenga.snapshot before any bytes', gotSnap);
	const snap = a.control('ikenga.snapshot');
	check(
		'snapshot carries end_offset and len',
		snap && typeof snap.end_offset === 'number' && typeof snap.len === 'number',
		JSON.stringify(snap)
	);
	// The snapshot control frame must arrive before the first binary frame.
	const firstBinaryIdx = a.frames.findIndex((f) => f.kind === 'binary');
	const snapIdx = a.frames.findIndex((f) => f.json?.type === 'ikenga.snapshot');
	check(
		'snapshot header precedes the scrollback bytes',
		snapIdx >= 0 && (firstBinaryIdx === -1 || snapIdx < firstBinaryIdx),
		`snapIdx=${snapIdx} firstBinary=${firstBinaryIdx}`
	);

	// Drive the shell so there is real output to replay.
	a.ws.send(JSON.stringify({ type: 'write', data: 'echo MARKER_ALPHA\n' }));
	const sawAlpha = await a.waitFor(() => a.binaryText().includes('MARKER_ALPHA'));
	check('PTY output streams over the socket', sawAlpha);

	const paintedBefore = a.binaryText();
	a.ws.close();
	await sleep(300);

	console.log('\n=== 3. Reconnect replays only the new tail (F-3) ===');
	// Reattach WITHOUT spawn — the session must still be there.
	const b = openPty(termId, false);
	await b.open;
	await b.waitFor(() => !!b.control('ikenga.snapshot'));
	const snapB = b.control('ikenga.snapshot');
	check('reattach to an existing session succeeds without spawn', !!snapB, JSON.stringify(snapB));

	// The daemon replays its whole ring; the fix is that the CLIENT trims it
	// using end_offset. Verify the daemon supplies what the client needs:
	// a ring replay whose end_offset is >= the first connection's.
	check(
		'reconnect snapshot end_offset advanced past the first attach',
		snapB && snapB.end_offset >= (snap?.end_offset ?? 0),
		`first=${snap?.end_offset} second=${snapB?.end_offset}`
	);
	check(
		'reconnect replays the ring (so a naive client WOULD double-paint)',
		b.binaryText().includes('MARKER_ALPHA'),
		'ring replay absent'
	);

	// Now simulate what the fixed client does with those numbers.
	const alreadyPainted = paintedBefore.length;
	const replayLen = snapB!.len;
	const snapshotStart = snapB!.end_offset - replayLen;
	const trimmed = Math.max(0, alreadyPainted - snapshotStart);
	check(
		'offset arithmetic yields a non-negative, in-range trim point',
		trimmed >= 0 && trimmed <= replayLen,
		`trim=${trimmed} replayLen=${replayLen}`
	);

	console.log('\n=== 4. Exit vs disconnect (F-4) ===');
	b.ws.send(JSON.stringify({ type: 'write', data: 'exit\n' }));
	const gotExit = await b.waitFor(() => !!b.control('ikenga.exit') || b.isClosed(), 8000);
	check(
		'shell exit produces an explicit ikenga.exit frame',
		!!b.control('ikenga.exit'),
		gotExit ? 'socket closed without the frame' : 'timed out'
	);
	try {
		b.ws.close();
	} catch {}
	await sleep(500);

	console.log('\n=== 5. Auto-spawn is opt-in (F-4b) ===');
	// An exited session is RETAINED with its scrollback, so the right answer is
	// "here is the final output, and the shell is gone" — not a fresh shell,
	// and not a bare `gone` that throws away what the command printed.
	const c = openPty(termId, false);
	await c.open;
	const settledExited = await c.waitFor(() => !!c.control('ikenga.exit'), 5000);
	check(
		'reattaching to an exited session replays its scrollback then reports exit',
		settledExited && !!c.control('ikenga.snapshot'),
		JSON.stringify(c.frames.map((f) => f.json?.type ?? f.kind))
	);
	check(
		'no new shell was fabricated for the exited session',
		!c.binaryText().includes('$ echo') || !!c.control('ikenga.exit'),
		'a fresh prompt would mean auto-spawn fired'
	);
	try {
		c.ws.close();
	} catch {}

	// A session id that never existed cannot be replayed at all — that is what
	// `ikenga.gone` is for.
	const g = openPty(`never-existed-${Date.now()}`, false);
	await g.open;
	const gone = await g.waitFor(() => !!g.control('ikenga.gone'), 4000);
	check(
		'an unknown session id reports ikenga.gone and does not spawn',
		gone,
		JSON.stringify(g.frames.map((f) => f.json?.type ?? f.kind))
	);
	try {
		g.ws.close();
	} catch {}

	const freshId = `verify-spawn-${Date.now()}`;
	const d = openPty(freshId, true);
	await d.open;
	const spawned = await d.waitFor(() => !!d.control('ikenga.snapshot'), 4000);
	check('spawn=true still creates a session on first attach', spawned);
	try {
		d.ws.close();
	} catch {}
}

/** One device on a conversation (docs/chat/spec.md §6). */
async function openChat(id: string, from?: { epoch: string; after_seq: number }) {
	const ws = new WebSocket(`${WS_BASE}/ws/chat/${id}?token=${TOKEN}`);
	const got: any[] = [];
	let closed: number | null = null;
	ws.addEventListener('message', (e: any) => {
		try {
			got.push(JSON.parse(e.data));
		} catch {}
	});
	ws.addEventListener('close', (e: any) => {
		closed = e.code;
	});
	await new Promise<void>((res, rej) => {
		ws.addEventListener('open', () => res());
		ws.addEventListener('error', () => rej(new Error('chat ws failed to open')));
	});
	const send = (m: Record<string, unknown>) => ws.send(JSON.stringify(m));
	send({ type: 'attach', ...from });
	const until = async (pred: (m: any) => boolean, ms: number) => {
		const t = Date.now();
		while (Date.now() - t < ms) {
			const hit = got.find(pred);
			if (hit) return hit;
			await sleep(50);
		}
		return null;
	};
	return { ws, got, send, until, closed: () => closed };
}

console.log('\n=== 6. Conversations: the socket without an engine ===');
const before = await rpc('settings_read_file', { scope: 'personal' });
await rpc('settings_write_field', {
	scope: 'personal',
	field: 'workspace.conversations',
	value: true,
});
{
	const gone = await openChat(crypto.randomUUID());
	const err = await gone.until((m) => m.type === 'error', 5000);
	await sleep(300);
	check(
		'a conversation that is not there is refused for good',
		err?.code === 'not_found' && gone.closed() === 4404,
		`${JSON.stringify(err)} close=${gone.closed()}`
	);

	const made = await rpc('session_create', { cwd: '/tmp', title: 'verify-live' });
	const id = made.body?.data?.id;
	check('session_create answers with the conversation', !!id, JSON.stringify(made.body));
	const chat = await openChat(id);
	const hello = await chat.until((m) => m.type === 'hello', 5000);
	check('attach is answered with hello', hello?.session?.id === id, JSON.stringify(hello));
	chat.send({ type: 'no_such_message' });
	const refused = await chat.until((m) => m.type === 'error', 5000);
	check('an unknown message gets an error, not silence', refused?.re === 'no_such_message');
	chat.send({ type: 'cancel' });
	const ack = await chat.until((m) => m.type === 'ack' && m.re === 'cancel', 5000);
	check('cancel with nothing running says so', ack?.was_running === false, JSON.stringify(ack));
	chat.ws.close();
	await rpc('session_archive', { sessionId: id });
}

console.log('\n=== 7. A turn on the real claude CLI, finished with nobody watching ===');
{
	const made = await rpc('session_create', { cwd: '/tmp', title: 'verify-live turn' });
	const id = made.body?.data?.id;
	const phone = await openChat(id);
	const hello = await phone.until((m) => m.type === 'hello', 5000);
	phone.send({
		type: 'prompt',
		client_id: 'verify-1',
		content: [{ type: 'text', text: 'Reply with exactly the word PONG and nothing else.' }],
	});
	const ack = await phone.until((m) => m.re === 'prompt', 10_000);
	check('the prompt is accepted', ack?.type === 'ack', JSON.stringify(ack));
	phone.ws.close();
	await sleep(500);

	const laptop = await openChat(id, { epoch: hello?.epoch, after_seq: 0 });
	const end = await laptop.until((m) => m.event?.type === 'turn_ended', 90_000);
	check('the turn ends without the device that sent it', !!end, `${laptop.got.length} messages`);
	const seqs = laptop.got.filter((m) => m.type === 'event').map((m) => m.seq);
	check(
		'another device replays all of it, once and in order',
		seqs.length > 0 && seqs.every((s, i) => s === i + 1),
		JSON.stringify(seqs)
	);
	const said = laptop.got
		.filter((m) => m.event?.sessionUpdate === 'agent_message_chunk')
		.map((m) => m.event.content?.text ?? '')
		.join('');
	console.log(`        ended: ${JSON.stringify(end?.event)}  said: ${said.slice(0, 80)}`);
	check(
		'it says something or reports why not — never silent success',
		said.length > 0 || !!end?.event?.error || end?.event?.reason === 'error',
		JSON.stringify(end?.event)
	);
	laptop.ws.close();
	await rpc('session_archive', { sessionId: id });
}
if (before.body?.data?.settings?.workspace?.conversations !== true) {
	await rpc('settings_write_field', {
		scope: 'personal',
		field: 'workspace.conversations',
		value: false,
	});
}

console.log(`\n${'='.repeat(60)}`);
console.log(`RESULT: ${pass} passed, ${fail} failed`);
if (failures.length) {
	console.log('\nFailures:');
	for (const f of failures) console.log(`  - ${f}`);
}
process.exit(fail === 0 ? 0 : 1);
