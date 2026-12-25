// Code to read. The whole text is there at once, in blocks the browser leaves out while
// they are out of sight, so selecting, copying and finding work across all of it. The
// colours come after, from a worker, and are put on a block when it is first seen.

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTheme } from '@/lib/theme';
import { blocksOf, COLOUR_UP_TO, type Coloured, type ColourJob, pieces, type TextBlock } from '../lib/colour';
import { detectLang } from '../lib/lang';

/** Of every line. The place of a line follows from it. */
const LINE = 18;
const SEEN_FROM = '800px 0px';

export function CodeBody({
	path,
	text,
	line,
	col,
}: {
	path: string;
	text: string;
	line?: number;
	col?: number;
}) {
	const dark = useTheme().resolvedTheme === 'dark';
	const blocks = useMemo(() => blocksOf(text), [text]);
	const colours = useColours(path, text, blocks, dark);
	const box = useRef<HTMLDivElement>(null);
	const lines = blocks.length ? blocks[blocks.length - 1].line + blocks[blocks.length - 1].lines : 0;
	const at = line && line > 0 ? Math.min(line, lines) : null;

	// biome-ignore lint/correctness/useExhaustiveDependencies: another text is another place
	useLayoutEffect(() => {
		const el = box.current;
		if (el && at !== null) el.scrollTop = Math.max(0, (at - 0.5) * LINE - el.clientHeight / 2);
	}, [at, blocks]);

	return (
		<div
			ref={box}
			// biome-ignore lint/a11y/noNoninteractiveTabindex: a long text is scrolled from the keyboard
			tabIndex={0}
			role="document"
			aria-label="File text"
			className="h-full overflow-auto bg-background px-4 py-3 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
		>
			<div className="relative w-max min-w-full">
				{at !== null && (
					<div
						aria-hidden
						data-line={at}
						className="absolute inset-x-0 rounded-[2px] bg-yellow-300/25 dark:bg-yellow-300/15"
						style={{ top: (at - 1) * LINE, height: LINE }}
					/>
				)}
				{blocks.map((b, i) => (
					<Block
						key={b.line}
						block={b}
						colours={colours?.[i]}
						caret={at !== null && col && at > b.line && at <= b.line + b.lines ? { line: at - 1 - b.line, col } : null}
					/>
				))}
			</div>
		</div>
	);
}

const Block = memo(
	function Block({
		block,
		colours,
		caret,
	}: {
		block: TextBlock;
		colours: Coloured | undefined;
		caret: { line: number; col: number } | null;
	}) {
		const el = useRef<HTMLPreElement>(null);
		const [seen, setSeen] = useState(typeof IntersectionObserver === 'undefined');
		useEffect(() => {
			if (seen || !el.current) return;
			const look = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setSeen(true), {
				rootMargin: SEEN_FROM,
			});
			look.observe(el.current);
			return () => look.disconnect();
		}, [seen]);
		const height = block.lines * LINE;
		return (
			<pre
				ref={el}
				className="relative m-0 whitespace-pre font-mono text-xs"
				style={{
					lineHeight: `${LINE}px`,
					height,
					contentVisibility: 'auto',
					containIntrinsicSize: `auto 100% ${height}px`,
				}}
			>
				{seen && colours
					? pieces(block.text, colours).map(([t, style], i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: they never move
							<span key={i} style={styleOf(style)}>
								{t}
							</span>
						))
					: block.text}
				{caret && (
					<span
						aria-hidden
						data-col={caret.col}
						className="absolute w-0.5 animate-pulse bg-primary motion-reduce:animate-none"
						style={{ top: caret.line * LINE + 2, height: LINE - 4, left: `${columnsBefore(block, caret)}ch` }}
					/>
				)}
			</pre>
		);
	},
	(a, b) =>
		a.block === b.block &&
		a.colours === b.colours &&
		a.caret?.line === b.caret?.line &&
		a.caret?.col === b.caret?.col
);

/** How far in the caret stands: every sign is as wide as the next, and a tab goes to
 *  the next eighth. */
function columnsBefore(block: TextBlock, caret: { line: number; col: number }): number {
	let from = 0;
	for (let i = 0; i < caret.line; i++) from = block.text.indexOf('\n', from) + 1;
	const before = block.text.slice(from, from + caret.col - 1).split('\n', 1)[0];
	let n = 0;
	for (const c of before) n = c === '\t' ? (Math.floor(n / 8) + 1) * 8 : n + 1;
	return n;
}

const styles = new Map<string, React.CSSProperties>();
/** `color:#abc;font-style:italic;` from the worker, as React wants it. */
function styleOf(css: string): React.CSSProperties {
	let made = styles.get(css);
	if (!made) {
		made = {
			color: /color:([^;]+)/.exec(css)?.[1],
			fontStyle: css.includes('font-style:italic') ? 'italic' : undefined,
			fontWeight: css.includes('font-weight') ? 600 : undefined,
			textDecoration: css.includes('underline') ? 'underline' : undefined,
		};
		styles.set(css, made);
	}
	return made;
}

function useColours(
	path: string,
	text: string,
	blocks: TextBlock[],
	dark: boolean
): (Coloured | undefined)[] | null {
	const [got, setGot] = useState<{ blocks: TextBlock[]; dark: boolean; all: (Coloured | undefined)[] } | null>(null);
	useEffect(() => {
		const lang = detectLang(path);
		if (lang === 'text' || text.length > COLOUR_UP_TO || typeof Worker === 'undefined') return;
		const worker = new Worker(new URL('../lib/colour-worker.ts', import.meta.url), { type: 'module' });
		const all: (Coloured | undefined)[] = new Array(blocks.length);
		// They come faster than they need to be drawn.
		let due = 0;
		worker.onmessage = (e: MessageEvent<Coloured>) => {
			all[e.data.block] = e.data;
			const last = e.data.block === blocks.length - 1;
			if (last) worker.terminate();
			if (due && !last) return;
			cancelAnimationFrame(due);
			due = requestAnimationFrame(() => {
				due = 0;
				setGot({ blocks, dark, all: [...all] });
			});
		};
		worker.postMessage({ blocks: blocks.map((b) => b.text), lang, dark } satisfies ColourJob);
		return () => {
			cancelAnimationFrame(due);
			worker.terminate();
		};
	}, [path, text, blocks, dark]);
	// The last theme's stay until the new ones are there; another text's never.
	return got?.blocks === blocks ? got.all : null;
}
