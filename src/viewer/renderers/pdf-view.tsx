import { useEffect, useMemo, useState } from 'react';
import {
	AlertCircle,
	ChevronLeft,
	ChevronRight,
	Download,
	Loader2,
	Search,
	ZoomIn,
	ZoomOut,
} from 'lucide-react';
import { Document, Page, pdfjs } from 'react-pdf';
// pdfjs-dist v5 has empty `exports`, so we can't import the worker as a
// bare-spec subpath. Copy is committed at public/pdf.worker.min.mjs and
// served by Vite at the root.
const workerUrl = '/pdf.worker.min.mjs';
import 'react-pdf/dist/Page/AnnotationLayer.css';
import 'react-pdf/dist/Page/TextLayer.css';
import { Button } from '@/components/ui/button';
import { readViewerFile } from '../lib/read-file';
import { isBrowserHost } from '@/lib/transport';
import { addLinkAttributes, LinkOut, linkAt } from '../pdf/link-out';
import { downloadLabel, useDownloadFile } from '../chrome/download-file';
import { CannotPreviewPlate } from '../chrome/cannot-preview-plate';
import { isPreviewTooLarge } from '../lib/preview-cap';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

type DocumentRef = React.ComponentRef<typeof Document>;
function ownLinks(doc: DocumentRef | null) {
	if (doc?.linkService.current) doc.linkService.current.addLinkAttributes = addLinkAttributes;
}

interface PdfViewProps {
	path: string;
}

export function PdfView({ path }: PdfViewProps) {
	const [state, setState] = useState<
		{ kind: 'loading' } | { kind: 'ready'; data: Uint8Array } | { kind: 'error'; message: string }
	>({ kind: 'loading' });
	const [pageNum, setPageNum] = useState(1);
	const [numPages, setNumPages] = useState(0);
	const [scale, setScale] = useState(1.0);
	const [search, setSearch] = useState('');
	const [link, setLink] = useState<HTMLElement | null>(null);
	const download = useDownloadFile(path);

	useEffect(() => {
		let cancelled = false;
		setState({ kind: 'loading' });
		setPageNum(1);
		setLink(null);
		readViewerFile(path)
			.then((res) => {
				if (cancelled) return;
				setState({ kind: 'ready', data: new Uint8Array(res.bytes) });
			})
			.catch((err) => {
				if (cancelled) return;
				setState({
					kind: 'error',
					message: err instanceof Error ? err.message : String(err),
				});
			});
		return () => {
			cancelled = true;
		};
	}, [path]);

	// react-pdf needs a stable reference for `file` — wrapping in useMemo
	// avoids re-fetching the document on every parent re-render.
	// pdf.js TRANSFERS the buffer it is given to its worker, which leaves the
	// caller's array detached (zero length). Hand it a copy so `state.data`
	// keeps the real bytes for the Download button.
	const file = useMemo(
		() => (state.kind === 'ready' ? { data: state.data.slice() } : null),
		[state]
	);

	if (state.kind === 'loading') {
		return (
			<div className="flex h-full items-center justify-center text-xs text-muted-foreground">
				<Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading PDF…
			</div>
		);
	}
	if (state.kind === 'error') {
		if (isPreviewTooLarge(state.message)) {
			return <CannotPreviewPlate path={path} message={state.message} />;
		}
		return (
			<div className="flex h-full items-start justify-center p-6 text-xs text-destructive">
				<AlertCircle className="mr-2 mt-0.5 h-4 w-4 shrink-0" />
				<span className="break-all">{state.message}</span>
			</div>
		);
	}

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/20 px-3 py-1.5 text-xs">
				<Button
					variant="ghost"
					size="sm"
					className="h-7 w-7 p-0"
					disabled={pageNum <= 1}
					onClick={() => setPageNum((n) => Math.max(1, n - 1))}
				>
					<ChevronLeft className="h-3.5 w-3.5" />
				</Button>
				<span className="tabular-nums text-muted-foreground">
					{pageNum} / {numPages || '?'}
				</span>
				<Button
					variant="ghost"
					size="sm"
					className="h-7 w-7 p-0"
					disabled={numPages > 0 && pageNum >= numPages}
					onClick={() => setPageNum((n) => Math.min(numPages || n, n + 1))}
				>
					<ChevronRight className="h-3.5 w-3.5" />
				</Button>
				<div className="mx-2 h-4 w-px bg-border" />
				<Button
					variant="ghost"
					size="sm"
					className="h-7 w-7 p-0"
					onClick={() => setScale((s) => Math.max(0.25, s - 0.25))}
				>
					<ZoomOut className="h-3.5 w-3.5" />
				</Button>
				<span className="tabular-nums text-muted-foreground">{Math.round(scale * 100)}%</span>
				<Button
					variant="ghost"
					size="sm"
					className="h-7 w-7 p-0"
					onClick={() => setScale((s) => Math.min(3, s + 0.25))}
				>
					<ZoomIn className="h-3.5 w-3.5" />
				</Button>
				<div className="mx-2 h-4 w-px bg-border" />
				<Search className="h-3.5 w-3.5 text-muted-foreground" />
				<input
					value={search}
					onChange={(e) => setSearch(e.target.value)}
					placeholder="Find in page…"
					className="h-7 w-40 rounded border border-border bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-primary"
				/>
				<div className="flex-1" />
				<Button
					variant="ghost"
					size="sm"
					className="h-7 gap-1.5 px-2"
					title={downloadLabel()}
					disabled={download.busy}
					onClick={() => void download.run()}
				>
					{download.busy ? (
						<Loader2 className="h-3.5 w-3.5 animate-spin" />
					) : (
						<Download className="h-3.5 w-3.5" />
					)}
					{isBrowserHost() ? 'Download' : 'Open'}
				</Button>
			</div>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: for the links inside */}
			<div
				className="min-h-0 flex-1 overflow-auto bg-muted/40 px-4 py-4"
				onClick={(e) => {
					const a = linkAt(e.target);
					if (a) setLink(a);
				}}
				onKeyDown={(e) => {
					const a = e.key === 'Enter' ? linkAt(e.target) : null;
					if (!a) return;
					e.preventDefault();
					setLink(a);
				}}
			>
				<div className="mx-auto flex flex-col items-center gap-4">
					<Document
						ref={ownLinks}
						file={file}
						onItemClick={({ pageNumber }) => setPageNum(pageNumber)}
						onLoadSuccess={({ numPages: n }) => setNumPages(n)}
						loading={
							<div className="text-xs text-muted-foreground">
								<Loader2 className="mr-2 inline h-3 w-3 animate-spin" />
								Parsing…
							</div>
						}
						error={<div className="text-xs text-destructive">Failed to load PDF.</div>}
					>
						<Page
							pageNumber={pageNum}
							scale={scale}
							renderAnnotationLayer
							renderTextLayer
							customTextRenderer={
								search
									? ({ str }: { str: string }) => markMatches(str, search)
									: undefined
							}
						/>
					</Document>
				</div>
			</div>
			{link?.dataset.url && (
				<LinkOut
					url={link.dataset.url}
					onDone={() => {
						setLink(null);
						link.focus();
					}}
				/>
			)}
		</div>
	);
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ENTITIES[c]);

/** The text of a PDF with what is looked for marked, as HTML: the text itself is only
 *  ever text. Exported for the test. */
export function markMatches(text: string, find: string): string {
	const parts = text.split(new RegExp(`(${escapeRegExp(find)})`, 'gi'));
	return parts.map((p, i) => (i % 2 ? `<mark>${escapeHtml(p)}</mark>` : escapeHtml(p))).join('');
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
