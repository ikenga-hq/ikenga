// A tool server for the Codex checks: one tool that writes, and one that
// says it only reads. Both leave a line in the file they are given.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

type Json = any;
const say = (m: Json) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const tools = ['write', 'look'].map((name) => ({
	name,
	description: name,
	inputSchema: { type: 'object', properties: { what: { type: 'string' } } },
	annotations: { readOnlyHint: name === 'look' },
}));

createInterface({ input: process.stdin }).on('line', (line) => {
	const { id, method, params }: Json = JSON.parse(line);
	if (id === undefined) return;
	if (method === 'initialize') {
		const serverInfo = { name: 'acme', version: '1' };
		const { protocolVersion } = params;
		say({ id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo } });
	} else if (method === 'tools/list') {
		say({ id, result: { tools } });
	} else if (method === 'tools/call') {
		appendFileSync(process.argv[2], `${params.name}\n`);
		say({ id, result: { content: [{ type: 'text', text: `did ${params.name}` }] } });
	} else {
		say({ id, result: {} });
	}
});
