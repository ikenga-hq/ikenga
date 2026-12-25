import { useMemo, useState } from 'react';
import {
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
import { isBrowserHost } from '@/lib/transport';
import { downloadLabel, useDownloadFile } from '../chrome/download-file';
import { FileProblem } from '../chrome/file-problem';
import { Opening } from '../chrome/opening';
import type { FileProblem as Problem } from '../lib/file-problem';
import { type LoadedFile, WithFile } from '../lib/with-file';
import { addLinkAttributes, LinkOut, linkAt } from '../pdf/link-out';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

type DocumentRef = React.ComponentRef<typeof Document>;
function ownLinks(doc: DocumentRef | null) {
	if (doc?.linkService.current) doc.linkService.current.addLinkAttributes = addLinkAttributes;
}

interface PdfViewProps {
	path: string;
}

export function PdfView({ path }: PdfViewProps) {
	return <WithFile path={path}>{(file) => <Pages key={path} loaded={file} />}</WithFile>;
}

function Pages({ loaded }: { loaded: LoadedFile }) {
	const { path } = loaded;
	const [pageNum, setPageNum] = useState(1);
	const [numPages, setNumPages] = useState(0);
	const [scale, setScale] = useState(1.0);
	const [search, setSearch] = useState('');
	const [problem, setProblem] = useState<Problem | null>(null);
	const [link, setLink] = useState<HTMLElement | null>(null);
	const download = useDownloadFile(path);

	// react-pdf needs a stable reference for `file`, and pdf.js transfers what it is
	// given to its worker: it gets a copy, or a second start would find it empty.
	const file = useMemo(() => ({ data: loaded.bytes.slice() }), [loaded]);

	if (problem) return <FileProblem path={path} problem={problem} />;

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/20 px-3 py-1.5 text-xs">
				<Button
					variant="ghost"
					size="sm"
					className="h-7 w-7 p-0"
					disabled={pageNum <= 1}
					aria-label="Previous page"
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
					aria-label="Next page"
					onClick={() => setPageNum((n) => Math.min(numPages || n, n + 1))}
				>
					<ChevronRight className="h-3.5 w-3.5" />
				</Button>
				<div className="mx-2 h-4 w-px bg-border" />
				<Button
					variant="ghost"
					size="sm"
					className="h-7 w-7 p-0"
					aria-label="Zoom out"
					onClick={() => setScale((s) => Math.max(0.25, s - 0.25))}
				>
					<ZoomOut className="h-3.5 w-3.5" />
				</Button>
				<span className="tabular-nums text-muted-foreground">{Math.round(scale * 100)}%</span>
				<Button
					variant="ghost"
					size="sm"
					className="h-7 w-7 p-0"
					aria-label="Zoom in"
					onClick={() => setScale((s) => Math.min(3, s + 0.25))}
				>
					<ZoomIn className="h-3.5 w-3.5" />
				</Button>
				<div className="mx-2 h-4 w-px bg-border" />
				<Search className="h-3.5 w-3.5 text-muted-foreground" />
				<input
					value={search}
					onChange={(e) => setSearch(e.target.value)}
					aria-label="Find on this page"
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
						onLoadError={(e) => setProblem({ kind: 'broken', detail: e.message })}
						// Its own question is the browser's, which the app's window hasn't got.
						onPassword={() => setProblem({ kind: 'locked' })}
						loading={<Opening path={path} />}
						error={null}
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
