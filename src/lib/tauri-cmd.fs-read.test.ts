import { expect, it } from 'vitest';
import { readResult } from './tauri-cmd';

const HI = new TextEncoder().encode('hi ü');
const like = { mime: 'text/plain', print: 'p1' };

/** As the app frames it: how long the note is, the note, the bytes. */
function framed(): ArrayBuffer {
	const note = new TextEncoder().encode(JSON.stringify(like));
	const all = new Uint8Array(4 + note.length + HI.length);
	new DataView(all.buffer).setUint32(0, note.length, true);
	all.set(note, 4);
	all.set(HI, 4 + note.length);
	return all.buffer;
}

it.each([
	['the app’s bytes', framed()],
	['the same as a list, where the webview has no better way', [...new Uint8Array(framed())]],
	['a server’s', { ...like, bytes64: btoa(String.fromCharCode(...HI)) }],
	['an older server’s', { ...like, bytes: [...HI] }],
])('%s', (_, got) => {
	const r = readResult(got);
	expect(r.bytes).toBeInstanceOf(Uint8Array);
	expect([...r.bytes]).toEqual([...HI]);
	expect({ mime: r.mime, print: r.print }).toEqual(like);
});

it('nothing in it', () => {
	expect(readResult({ ...like, bytes64: '' }).bytes).toHaveLength(0);
});
