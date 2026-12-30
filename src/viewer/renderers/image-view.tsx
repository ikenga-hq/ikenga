// A picture: as large as fits, or any size, moved about with the hand or the keys.

import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Download, Loader2, Maximize, Minus, Plus } from 'lucide-react';
import { IconButton } from '@/components/ui/icon-button';
import { sizeText } from '@/lib/work-lists/words';
import { downloadLabel, useDownloadFile } from '../chrome/download-file';
import { FileProblem } from '../chrome/file-problem';
import { basename, extname } from '../lib/path';
import { type LoadedFile, WithFile } from '../lib/with-file';

interface ImageViewProps {
	path: string;
}

const STEPS = [0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 12, 16];
const EDGE = 24;
/** From here on its dots are looked at, not the picture: they stay sharp. */
const DOTS = 3;

export function ImageView({ path }: ImageViewProps) {
	return <WithFile path={path}>{(file) => <Picture key={file.path} file={file} />}</WithFile>;
}

/** "PNG, 1200 × 860, 84 KB". */
export function describe(path: string, bytes: number, size: { w: number; h: number } | null): string {
	const kind = extname(path).slice(1).toUpperCase().replace('JPG', 'JPEG') || 'Picture';
	const dots = size && kind !== 'SVG' ? `${size.w} × ${size.h}` : null;
	return [kind, dots, sizeText(bytes)].filter(Boolean).join(', ');
}

function Picture({ file }: { file: LoadedFile }) {
	const [url, setUrl] = useState<string | null>(null);
	const [size, setSize] = useState<{ w: number; h: number } | null>(null);
	/** `null`: all of it, but no larger than it is. */
	const [zoom, setZoom] = useState<number | null>(null);
	const [view, setView] = useState({ w: 0, h: 0 });
	const [failed, setFailed] = useState(false);
	const box = useRef<HTMLDivElement>(null);
	const download = useDownloadFile(file.path);

	useEffect(() => {
		const made = URL.createObjectURL(
			new Blob([file.bytes as Uint8Array<ArrayBuffer>], { type: file.mime || 'image/*' })
		);
		setUrl(made);
		setFailed(false);
		return () => URL.revokeObjectURL(made);
	}, [file]);

	useLayoutEffect(() => {
		const el = box.current;
		if (!el || typeof ResizeObserver === 'undefined') return;
		// The room without scroll bars, or fitting would bring them and take them away.
		const seen = new ResizeObserver(() => setView({ w: el.offsetWidth, h: el.offsetHeight }));
		seen.observe(el);
		return () => seen.disconnect();
	}, []);

	const fit =
		size && view.w > 0
			? Math.min(1, Math.max(0.01, Math.min((view.w - 2 * EDGE) / size.w, (view.h - 2 * EDGE) / size.h)))
			: 1;
	const scale = zoom ?? fit;

	// What is under the pointer, or in the middle, stays there at another size.
	const hold = useRef<{ x: number; y: number; atX: number; atY: number } | null>(null);
	const resize = (next: number | null, at?: { x: number; y: number }) => {
		const el = box.current;
		const img = el?.querySelector('img');
		if (el && img) {
			const b = el.getBoundingClientRect();
			const p = img.getBoundingClientRect();
			const x = at?.x ?? b.left + b.width / 2;
			const y = at?.y ?? b.top + b.height / 2;
			hold.current = { x: (x - p.left) / p.width, y: (y - p.top) / p.height, atX: x, atY: y };
		}
		setZoom(next);
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: once the new size is drawn
	useLayoutEffect(() => {
		const el = box.current;
		const img = el?.querySelector('img');
		const h = hold.current;
		hold.current = null;
		if (!el || !img || !h) return;
		const p = img.getBoundingClientRect();
		el.scrollLeft += p.left + h.x * p.width - h.atX;
		el.scrollTop += p.top + h.y * p.height - h.atY;
	}, [scale]);
	const step = (by: 1 | -1, at?: { x: number; y: number }) => {
		const next =
			by === 1 ? STEPS.find((s) => s > scale + 0.001) : STEPS.findLast((s) => s < scale - 0.001);
		if (next !== undefined) resize(next, at);
	};
	const latest = useRef(step);
	latest.current = step;

	// The wheel with Ctrl would change the size of all of Ikenga.
	useEffect(() => {
		const el = box.current;
		if (!el) return;
		let turned = 0;
		const onWheel = (e: WheelEvent) => {
			if (!e.ctrlKey && !e.metaKey) return;
			e.preventDefault();
			// A trackpad sends many small ones.
			turned += e.deltaY;
			if (Math.abs(turned) < 30) return;
			latest.current(turned < 0 ? 1 : -1, { x: e.clientX, y: e.clientY });
			turned = 0;
		};
		el.addEventListener('wheel', onWheel, { passive: false });
		return () => el.removeEventListener('wheel', onWheel);
	}, []);

	const held = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
	const [dragging, setDragging] = useState(false);
	const larger = size !== null && (size.w * scale > view.w || size.h * scale > view.h);

	const onKeyDown = (e: KeyboardEvent) => {
		if (e.target !== box.current || e.ctrlKey || e.metaKey || e.altKey) return;
		const act: Record<string, () => void> = {
			'+': () => step(1),
			'=': () => step(1),
			'-': () => step(-1),
			'0': () => resize(null),
			'1': () => resize(1),
		};
		if (!act[e.key]) return;
		e.preventDefault();
		act[e.key]();
	};

	if (failed) return <FileProblem path={file.path} problem={{ kind: 'broken' }} />;

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border bg-[var(--bg-surface)] px-3 py-1.5 text-xs text-muted-foreground">
				<span className="mr-auto tabular-nums">{describe(file.path, file.bytes.length, size)}</span>
				<IconButton aria-label="Smaller" disabled={scale <= STEPS[0]} onClick={() => step(-1)}>
					<Minus aria-hidden className="h-3.5 w-3.5" />
				</IconButton>
				<span className="min-w-10 text-center tabular-nums">{Math.round(scale * 100)}%</span>
				<IconButton aria-label="Larger" disabled={scale >= STEPS[STEPS.length - 1]} onClick={() => step(1)}>
					<Plus aria-hidden className="h-3.5 w-3.5" />
				</IconButton>
				<IconButton aria-label="Show all of it" active={zoom === null} onClick={() => resize(null)}>
					<Maximize aria-hidden className="h-3.5 w-3.5" />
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
			<section
				ref={box}
				aria-label="Picture"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: moved about by keyboard
				tabIndex={0}
				onKeyDown={onKeyDown}
				onDoubleClick={(e) => resize(zoom === null && fit < 1 ? 1 : null, { x: e.clientX, y: e.clientY })}
				onPointerDown={(e) => {
					if (e.button !== 0 || e.pointerType === 'touch' || !larger) return;
					const el = e.currentTarget;
					// On a scroll bar it is the bar that is meant.
					if (e.nativeEvent.offsetX > el.clientWidth && e.target === el) return;
					held.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
					el.setPointerCapture(e.pointerId);
					setDragging(true);
				}}
				onPointerMove={(e) => {
					const h = held.current;
					if (!h) return;
					e.currentTarget.scrollLeft = h.left + h.x - e.clientX;
					e.currentTarget.scrollTop = h.top + h.y - e.clientY;
				}}
				onLostPointerCapture={() => {
					held.current = null;
					setDragging(false);
				}}
				className="min-h-0 flex-1 overflow-auto bg-[radial-gradient(circle,_var(--muted)_1px,_transparent_1px)] outline-none [background-size:16px_16px] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
				style={{ cursor: larger ? (dragging ? 'grabbing' : 'grab') : undefined }}
			>
				<div className="flex min-h-full w-max min-w-full items-center justify-center">
					{url && (
						<img
							src={url}
							alt={basename(file.path)}
							draggable={false}
							onLoad={(e) => setSize({
									// A drawing need not say how large it is.
									w: e.currentTarget.naturalWidth || 300,
									h: e.currentTarget.naturalHeight || 150,
								})}
							onError={() => setFailed(true)}
							className="m-6 max-w-none select-none"
							style={
								size
									? {
											width: size.w * scale,
											height: size.h * scale,
											imageRendering: scale >= DOTS ? 'pixelated' : undefined,
										}
									: // Not at its full size for a moment, before it is known.
										{ visibility: 'hidden', position: 'absolute' }
							}
						/>
					)}
				</div>
			</section>
		</div>
	);
}
