// All pages of a PDF in one scroll, of which only those near the eye are drawn.

import {
	type ComponentProps,
	type KeyboardEvent,
	type MouseEvent,
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react';
import { type Document, Page } from 'react-pdf';
import {
	ChevronDown,
	ChevronUp,
	Download,
	Loader2,
	Minus,
	MoveHorizontal,
	Plus,
	Search,
	X,
} from 'lucide-react';
import { IconButton } from '@/components/ui/icon-button';
import { downloadLabel, useDownloadFile } from '../chrome/download-file';
import { type Match, MOST, markParts } from './find';
import { EDGE, layOut, pageAt, type Size } from './layout';
import { LinkOut, linkAt } from './link-out';
import { type Find, type PdfFile, useFind } from './use-find';

const STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
/** A page's picture is never larger than this many dots. */
const MOST_DOTS = 16_000_000;

export type GoTo = NonNullable<ComponentProps<typeof Document>['onItemClick']>;

export function Reader({
	path,
	pdf,
	goTo,
	guessed,
}: {
	path: string;
	pdf: PdfFile;
	/** Set here: links inside the file lead to it. */
	goTo: RefObject<GoTo | undefined>;
	/** Some of its text is drawn without knowing which signs it means. */
	guessed: boolean;
}) {
	const pages = pdf.numPages;
	const box = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLInputElement>(null);
	const [link, setLink] = useState<HTMLElement | null>(null);
	const [view, setView] = useState({ width: 0, height: 0 });
	const [sizes, setSizes] = useState<ReadonlyMap<number, Size>>(new Map());
	/** `null`: as wide as there is room, but no larger than it is. */
	const [zoom, setZoom] = useState<number | null>(null);
	const [top, setTop] = useState(0);
	const [drawn, setDrawn] = useState<[number, number]>([1, 1]);
	const [words, setWords] = useState('');
	const download = useDownloadFile(path);

	const learn = useCallback((page: number, size: Size) => {
		setSizes((was) => {
			const s = was.get(page) ?? was.get(1);
			if (was.has(page) && s?.width === size.width && s.height === size.height) return was;
			return new Map(was).set(page, size);
		});
	}, []);
	useEffect(() => {
		let on = true;
		pdf.getPage(1).then(
			(p) => {
				const { width, height } = p.getViewport({ scale: 1 });
				if (on) learn(1, { width, height });
			},
			() => {
				if (on) learn(1, { width: 612, height: 792 });
			}
		);
		return () => {
			on = false;
		};
	}, [pdf, learn]);

	useLayoutEffect(() => {
		const el = box.current;
		if (!el) return;
		const measure = () => setView({ width: el.clientWidth, height: el.clientHeight });
		measure();
		if (typeof ResizeObserver === 'undefined') return;
		const seen = new ResizeObserver(measure);
		seen.observe(el);
		return () => seen.disconnect();
	}, []);

	const known = sizes.size > 0;
	const natural = useMemo(() => layOut(pages, sizes, 1).width - 2 * EDGE, [pages, sizes]);
	const fit = view.width > 0 ? Math.min(1, Math.max(0.1, (view.width - 2 * EDGE) / natural)) : 1;
	const scale = zoom ?? fit;
	const layout = useMemo(() => layOut(pages, sizes, scale), [pages, sizes, scale]);

	// The place read stays where it is when a page turns out larger, or at another zoom.
	const place = useRef({ page: 1, part: 0 });
	const note = useCallback(() => {
		const y = box.current?.scrollTop ?? 0;
		const page = pageAt(layout, y);
		const [from, to] = [layout.tops[page - 1], layout.tops[page]];
		place.current = { page, part: (y - from) / (to - from) };
		setTop(y);
	}, [layout]);
	const laid = useRef(layout);
	useLayoutEffect(() => {
		const el = box.current;
		if (!el || laid.current === layout) return;
		laid.current = layout;
		const { page, part } = place.current;
		const [from, to] = [layout.tops[page - 1], layout.tops[page]];
		el.scrollTop = Math.max(0, from + part * (to - from));
		setTop(el.scrollTop);
	}, [layout]);

	const now = pageAt(layout, top + view.height / 3);
	const page = useRef(now);
	page.current = now;
	const from = pageAt(layout, top - view.height / 2);
	const to = pageAt(layout, top + view.height * 1.5);
	// Pages that only rush by are not drawn.
	useEffect(() => {
		const t = setTimeout(() => setDrawn([from, to]), 40);
		return () => clearTimeout(t);
	}, [from, to]);

	/** `y`: how far down the page, from 0 to 1; it comes to a third of the window. */
	const go = useCallback(
		(n: number, at?: { y: number; x?: number }) => {
			const el = box.current;
			if (!el) return;
			const to = Math.max(1, Math.min(n, pages));
			const start = layout.tops[to - 1];
			if (!at) el.scrollTop = start - EDGE / 2;
			else {
				const size = sizes.get(to) ?? sizes.get(1);
				el.scrollTop = start + at.y * (size?.height ?? 0) * scale - el.clientHeight / 3;
				if (at.x !== undefined && size && el.scrollWidth > el.clientWidth) {
					el.scrollLeft = at.x * size.width * scale - el.clientWidth / 3;
				}
			}
			note();
		},
		[layout, pages, sizes, scale, note]
	);
	/** The place of a point of page `n`, whose size may only now be known. */
	const goToPoint = useCallback(
		async (n: number, x: number | null, y: number) => {
			const p = await pdf.getPage(n).catch(() => null);
			if (!p) return null;
			const v = p.getViewport({ scale: 1 });
			learn(n, { width: v.width, height: v.height });
			const [vx, vy] = v.convertToViewportPoint(x ?? 0, y);
			return { y: vy / v.height, x: x === null ? undefined : vx / v.width };
		},
		[pdf, learn]
	);
	const latest = useRef(go);
	latest.current = go;
	const wanted = useRef(0);
	const show = useCallback(
		async (n: number, x: number | null, y: number | null) => {
			const turn = ++wanted.current;
			const at = y === null ? null : await goToPoint(n, x, y);
			// The new size, if there is one, is laid out by now.
			if (at) await new Promise((r) => requestAnimationFrame(r));
			if (turn === wanted.current) latest.current(n, at ?? undefined);
		},
		[goToPoint]
	);
	goTo.current = ({ dest, pageNumber }) => {
		const [, how, a, b] = (Array.isArray(dest) ? dest : []) as [
			unknown,
			{ name?: string }?,
			unknown?,
			unknown?,
		];
		const y = how?.name === 'XYZ' ? b : how?.name === 'FitH' || how?.name === 'FitBH' ? a : null;
		void show(pageNumber, null, typeof y === 'number' ? y : null);
	};

	const { find, step, stop } = useFind(
		pdf,
		words,
		useCallback(() => page.current, [])
	);
	const match: Match | undefined = find.matches[find.at];
	useEffect(() => {
		if (match) void show(match.page, match.x, match.y);
	}, [match, show]);

	const zoomBy = (by: 1 | -1) => {
		const next =
			by === 1 ? STEPS.find((s) => s > scale + 0.001) : STEPS.findLast((s) => s < scale - 0.001);
		if (next !== undefined) setZoom(next);
	};

	const onKeyDown = (e: KeyboardEvent) => {
		const mod = e.ctrlKey || e.metaKey;
		if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
			e.preventDefault();
			e.stopPropagation();
			input.current?.select();
			return;
		}
		if (e.key === 'F3') {
			e.preventDefault();
			step(e.shiftKey ? -1 : 1);
			return;
		}
		if (e.target !== box.current || mod || e.altKey) return;
		const wide = (box.current?.scrollWidth ?? 0) > (box.current?.clientWidth ?? 0) + 1;
		const act: Record<string, () => void> = {
			'+': () => zoomBy(1),
			'=': () => zoomBy(1),
			'-': () => zoomBy(-1),
			'0': () => setZoom(null),
			...(wide ? {} : { ArrowRight: () => go(now + 1), ArrowLeft: () => go(now - 1) }),
		};
		if (!act[e.key]) return;
		e.preventDefault();
		act[e.key]();
	};

	const follow = (target: EventTarget) => {
		const a = linkAt(target);
		if (a) setLink(a);
		return a !== null;
	};

	const list: number[] = [];
	for (
		let n = Math.max(1, Math.min(from, drawn[0]));
		n <= Math.min(pages, Math.max(to, drawn[1]));
		n++
	) {
		if ((n >= from && n <= to) || (n >= drawn[0] && n <= drawn[1])) list.push(n);
	}

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: shortcuts for what is inside
		<div className="flex h-full flex-col" onKeyDown={onKeyDown}>
			<div className="flex shrink-0 flex-wrap items-center gap-x-1 gap-y-1 border-b border-border bg-[var(--bg-surface)] px-3 py-1.5 text-xs text-muted-foreground">
				<IconButton aria-label="Previous page" disabled={now <= 1} onClick={() => go(now - 1)}>
					<ChevronUp aria-hidden className="h-3.5 w-3.5" />
				</IconButton>
				<PageNumber now={now} pages={pages} onGo={(n) => go(n)} />
				<IconButton aria-label="Next page" disabled={now >= pages} onClick={() => go(now + 1)}>
					<ChevronDown aria-hidden className="h-3.5 w-3.5" />
				</IconButton>
				<div className="flex-1" />
				<IconButton aria-label="Smaller" disabled={scale <= STEPS[0]} onClick={() => zoomBy(-1)}>
					<Minus aria-hidden className="h-3.5 w-3.5" />
				</IconButton>
				<span className="min-w-10 text-center tabular-nums">{Math.round(scale * 100)}%</span>
				<IconButton
					aria-label="Larger"
					disabled={scale >= STEPS[STEPS.length - 1]}
					onClick={() => zoomBy(1)}
				>
					<Plus aria-hidden className="h-3.5 w-3.5" />
				</IconButton>
				<IconButton
					aria-label="Fit to the width"
					active={zoom === null}
					onClick={() => setZoom(null)}
				>
					<MoveHorizontal aria-hidden className="h-3.5 w-3.5" />
				</IconButton>
				<IconButton
					aria-label={downloadLabel()}
					title={downloadLabel()}
					disabled={download.busy}
					onClick={() => void download.run()}
				>
					{download.busy ? (
						<Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" />
					) : (
						<Download aria-hidden className="h-3.5 w-3.5" />
					)}
				</IconButton>
			</div>
			<FindBar
				input={input}
				words={words}
				onWords={setWords}
				find={find}
				pages={pages}
				step={step}
				stop={stop}
			/>
			{guessed && (
				<p
					role="status"
					className="shrink-0 border-b border-border px-3 py-1.5 text-xs text-muted-foreground"
				>
					Some characters may be wrong. Open it in another app to be sure.
				</p>
			)}
			<div
				ref={box}
				role="document"
				aria-label="Pages"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: scrolled by keyboard
				tabIndex={0}
				onScroll={note}
				onClick={(e: MouseEvent) => {
					if (follow(e.target)) e.preventDefault();
				}}
				onKeyDownCapture={(e) => {
					if (e.key === 'Enter' && follow(e.target)) e.preventDefault();
				}}
				className="min-h-0 flex-1 overflow-auto bg-muted/40 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
			>
				<div
					className="relative mx-auto"
					style={{ height: layout.height, width: layout.width, minWidth: '100%' }}
				>
					{known &&
						list.map((n) => {
							const size = sizes.get(n) ?? sizes.get(1) ?? { width: 612, height: 792 };
							const width = Math.floor(size.width * scale);
							return (
								<div
									key={n}
									data-page={n}
									className="absolute left-1/2 -translate-x-1/2 bg-white shadow-sm"
									style={{
										top: layout.tops[n - 1],
										width,
										height: Math.floor(size.height * scale),
									}}
								>
									{n >= drawn[0] && n <= drawn[1] && (
										<OnePage
											n={n}
											size={size}
											scale={scale}
											matches={find.matches}
											match={match}
											learn={learn}
										/>
									)}
								</div>
							);
						})}
				</div>
			</div>
			{link?.dataset.url && (
				<LinkOut
					url={link.dataset.url}
					onDone={() => {
						setLink(null);
						(link.isConnected ? link : box.current)?.focus();
					}}
				/>
			)}
		</div>
	);
}

function OnePage({
	n,
	size,
	scale,
	matches,
	match,
	learn,
}: {
	n: number;
	size: Size;
	scale: number;
	matches: Match[];
	match: Match | undefined;
	learn: (page: number, size: Size) => void;
}) {
	const [bad, setBad] = useState(false);
	const [missing, setMissing] = useState(false);
	const here = useMemo(() => {
		const items = new Map<number, { from: number; to: number; now: boolean }[]>();
		// They are in the order of the pages.
		let i = 0;
		let end = matches.length;
		while (i < end) {
			const mid = (i + end) >> 1;
			if (matches[mid].page < n) i = mid + 1;
			else end = mid;
		}
		for (; i < matches.length && matches[i].page === n; i++) {
			for (const p of matches[i].parts) {
				const at = items.get(p.item) ?? [];
				at.push({ from: p.from, to: p.to, now: matches[i] === match });
				items.set(p.item, at);
			}
		}
		return items;
	}, [matches, match, n]);
	// The same as long as this page's marks are: the words are laid out anew for each.
	const key = JSON.stringify([...here]);
	const marks = useMemo(() => {
		if (key === '[]') return undefined;
		const items = new Map<number, { from: number; to: number; now: boolean }[]>(JSON.parse(key));
		return ({ str, itemIndex }: { str: string; itemIndex: number }) =>
			markParts(str, items.get(itemIndex) ?? []);
	}, [key]);
	const dots = size.width * size.height * scale * scale;
	const ratio = Math.min(devicePixelRatio || 1, Math.sqrt(MOST_DOTS / dots));
	if (bad) return <Note>Page {n} can’t be shown.</Note>;
	return (
		<>
			<Page
				pageNumber={n}
				scale={scale}
				devicePixelRatio={ratio}
				renderAnnotationLayer
				renderTextLayer
				customTextRenderer={marks}
				onLoadSuccess={(p) => learn(n, { width: p.originalWidth, height: p.originalHeight })}
				onLoadError={() => setBad(true)}
				onRenderError={() => setBad(true)}
				onRenderSuccess={(p) => setMissing(lacksPicture(p))}
				loading={null}
				error={null}
			/>
			{missing && (
				<p
					role="status"
					className="absolute inset-x-0 top-0 z-10 border-b border-neutral-300 bg-white px-4 py-2 text-[13px] text-neutral-700"
				>
					A picture on this page can’t be shown. Open the file in another app to see it.
				</p>
			)}
		</>
	);
}

/** pdf.js leaves out a picture it can't read, and only says so in its log. */
export function lacksPicture(page: { objs: unknown; commonObjs: unknown }): boolean {
	return [page.objs, page.commonObjs].some((all) => {
		for (const [id, got] of all as Iterable<[string, unknown]>) {
			if (/(^|_)img_/.test(id) && got === null) return true;
		}
		return false;
	});
}

const Note = ({ children }: { children: ReactNode }) => (
	<p className="p-4 text-[13px] text-neutral-600">{children}</p>
);

function PageNumber({
	now,
	pages,
	onGo,
}: {
	now: number;
	pages: number;
	onGo: (n: number) => void;
}) {
	const [typed, setTyped] = useState<string | null>(null);
	const done = () => {
		const n = Number.parseInt(typed ?? '', 10);
		setTyped(null);
		if (n >= 1) onGo(n);
	};
	return (
		<span className="flex items-center gap-1.5 tabular-nums">
			Page
			<input
				type="text"
				inputMode="numeric"
				aria-label="Page number"
				value={typed ?? String(now)}
				onFocus={(e) => e.target.select()}
				onChange={(e) => setTyped(e.target.value.replace(/\D/g, ''))}
				onBlur={() => setTyped(null)}
				onKeyDown={(e) => {
					if (e.key === 'Enter') done();
					else if (e.key === 'Escape') setTyped(null);
				}}
				style={{ width: `${Math.max(2, String(pages).length) + 2}ch` }}
				className="h-6 rounded-[var(--radius-sm)] border border-border bg-transparent text-center text-xs text-foreground outline-none focus:border-ring"
			/>
			of {pages.toLocaleString()}
		</span>
	);
}

/** What the search says of itself. */
export function said(find: Find, pages: number): string {
	const n = find.matches.length;
	const many = n >= MOST ? `the first ${MOST.toLocaleString()}` : n.toLocaleString();
	// No place yet: what is found so far is all before the page one is on.
	const count = find.at === -1 ? many : `${(find.at + 1).toLocaleString()} of ${many}`;
	const page = find.pages.toLocaleString();
	switch (find.state) {
		case 'idle':
			return '';
		case 'looking':
			return `${n > 0 ? `${count} so far` : 'Looking'}, page ${page} of ${pages.toLocaleString()}`;
		case 'stopped':
			return `${n > 0 ? count : 'Nothing found'} up to page ${page}`;
		default:
			if (n > 0) return count;
			return find.text ? 'Not found' : 'No text to find: the pages are pictures';
	}
}

function FindBar({
	input,
	words,
	onWords,
	find,
	pages,
	step,
	stop,
}: {
	input: RefObject<HTMLInputElement | null>;
	words: string;
	onWords: (words: string) => void;
	find: Find;
	pages: number;
	step: (by: 1 | -1) => void;
	stop: () => void;
}) {
	return (
		<div className="shrink-0 border-b border-border px-3 py-1.5">
			<div className="flex flex-wrap items-center gap-x-2 rounded-[var(--radius-sm)] border border-border px-2.5 focus-within:border-ring">
				<Search aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
				<input
					ref={input}
					type="text"
					aria-label="Find in this file"
					placeholder="Find in this file"
					value={words}
					onChange={(e) => onWords(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === 'Enter') {
							e.preventDefault();
							step(e.shiftKey ? -1 : 1);
						} else if (e.key === 'Escape' && words !== '') {
							e.stopPropagation();
							onWords('');
						}
					}}
					className="h-7 min-w-24 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted-foreground"
				/>
				<span role="status" className="text-xs tabular-nums text-muted-foreground">
					{said(find, pages)}
				</span>
				{find.state === 'looking' && (
					<button
						type="button"
						className="rounded-[var(--radius-sm)] text-xs text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
						onClick={stop}
					>
						Stop
					</button>
				)}
				{find.matches.length > 0 && (
					<>
						<IconButton aria-label="Previous match" onClick={() => step(-1)}>
							<ChevronUp aria-hidden className="h-3.5 w-3.5" />
						</IconButton>
						<IconButton aria-label="Next match" onClick={() => step(1)}>
							<ChevronDown aria-hidden className="h-3.5 w-3.5" />
						</IconButton>
					</>
				)}
				{words !== '' && (
					<IconButton
						aria-label="Clear"
						onClick={() => {
							onWords('');
							input.current?.focus();
						}}
					>
						<X aria-hidden className="h-3.5 w-3.5" />
					</IconButton>
				)}
			</div>
		</div>
	);
}
