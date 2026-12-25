// Colours code away from the window: a megabyte takes seconds. From the top, a block
// at a time, each going on from where the one before it ended.

import type { LanguageInput } from 'shiki/core';
import { createHighlighterCore } from 'shiki/core';
import { createOnigurumaEngine } from 'shiki/engine/oniguruma';
import type { Coloured, ColourJob } from './colour';

/** By the names in `lang.ts`. */
const LANGS: Record<string, () => LanguageInput> = {
	ts: () => import('shiki/langs/typescript.mjs'),
	tsx: () => import('shiki/langs/tsx.mjs'),
	js: () => import('shiki/langs/javascript.mjs'),
	jsx: () => import('shiki/langs/jsx.mjs'),
	json: () => import('shiki/langs/json.mjs'),
	json5: () => import('shiki/langs/json5.mjs'),
	yaml: () => import('shiki/langs/yaml.mjs'),
	toml: () => import('shiki/langs/toml.mjs'),
	md: () => import('shiki/langs/markdown.mjs'),
	mdx: () => import('shiki/langs/mdx.mjs'),
	html: () => import('shiki/langs/html.mjs'),
	xml: () => import('shiki/langs/xml.mjs'),
	css: () => import('shiki/langs/css.mjs'),
	scss: () => import('shiki/langs/scss.mjs'),
	sass: () => import('shiki/langs/sass.mjs'),
	rust: () => import('shiki/langs/rust.mjs'),
	python: () => import('shiki/langs/python.mjs'),
	ruby: () => import('shiki/langs/ruby.mjs'),
	go: () => import('shiki/langs/go.mjs'),
	java: () => import('shiki/langs/java.mjs'),
	kotlin: () => import('shiki/langs/kotlin.mjs'),
	swift: () => import('shiki/langs/swift.mjs'),
	shell: () => import('shiki/langs/shellscript.mjs'),
	sql: () => import('shiki/langs/sql.mjs'),
	graphql: () => import('shiki/langs/graphql.mjs'),
	docker: () => import('shiki/langs/docker.mjs'),
	make: () => import('shiki/langs/make.mjs'),
};
const ITALIC = 1;
const BOLD = 2;
const UNDERLINE = 4;

export async function colour(job: ColourJob, say: (c: Coloured) => void): Promise<void> {
	const lang = LANGS[job.lang];
	if (!lang) return;
	const theme = job.dark ? 'github-dark' : 'github-light';
	const shiki = await createHighlighterCore({
		engine: createOnigurumaEngine(import('shiki/wasm')),
		langs: [lang()],
		themes: [
			job.dark
				? import('shiki/themes/github-dark.mjs')
				: import('shiki/themes/github-light.mjs'),
		],
	});
	const name = shiki.getLoadedLanguages().find((l) => l === job.lang) ?? shiki.getLoadedLanguages()[0];
	const styles: string[] = [];
	const known = new Map<string, number>();
	const styleAt = (style: string) => {
		const at = known.get(style) ?? styles.push(style) - 1;
		known.set(style, at);
		return at;
	};
	let state: ReturnType<typeof shiki.getLastGrammarState> | undefined;
	job.blocks.forEach((text, block) => {
		const lines = shiki.codeToTokensBase(text, {
			lang: name,
			theme,
			grammarState: state,
			// A line of a packed file: no one reads it, and it takes for ever.
			tokenizeMaxLineLength: 10_000,
		});
		state = shiki.getLastGrammarState(lines);
		const runs: number[] = [];
		let at = 0;
		for (const t of lines.flat()) {
			// What lies between, a line end: with what was before it.
			if (t.offset > at) {
				if (runs.length > 0) runs[runs.length - 2] += t.offset - at;
				else runs.push(t.offset - at, styleAt(''));
			}
			at = t.offset + t.content.length;
			const f = Math.max(0, t.fontStyle ?? 0);
			const style = `color:${t.color};${f & ITALIC ? 'font-style:italic;' : ''}${f & BOLD ? 'font-weight:600;' : ''}${f & UNDERLINE ? 'text-decoration:underline;' : ''}`;
			runs.push(t.content.length, styleAt(style));
		}
		say({ block, runs: Uint32Array.from(runs), styles: [...styles] });
	});
}

// Not where a test calls `colour` itself.
if (typeof document === 'undefined') {
	const page = globalThis as unknown as Pick<Worker, 'postMessage' | 'onmessage'>;
	page.onmessage = (e: MessageEvent<ColourJob>) => {
		// Without colours it is still the text.
		colour(e.data, (c) => page.postMessage(c)).catch((err) => console.warn('[viewer] colours', err));
	};
}
