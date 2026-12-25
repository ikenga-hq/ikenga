// @vitest-environment node

import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

// The app serves its own copies: they must be from the pdf.js that is built in.
it.each([
	['pdf.worker.min.mjs', 'build/pdf.worker.min.mjs'],
	['pdf/openjpeg.wasm', 'wasm/openjpeg.wasm'],
])('public/%s is the one of the installed pdf.js', (ours, theirs) => {
	const reactPdf = realpathSync('node_modules/react-pdf');
	const pdfjs = path.join(path.dirname(reactPdf), 'pdfjs-dist');
	expect(
		readFileSync(path.join('public', ours)).equals(readFileSync(path.join(pdfjs, theirs)))
	).toBe(true);
});
