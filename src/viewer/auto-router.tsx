import { FileText, Loader2 } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import {
	currentShare,
	isReadOnlyShare,
	isRemoteWebSession,
	type ShareSelection,
} from '@/lib/transport';
import { FolderRefused } from '@/components/folder-refused';
import { CannotShow } from './chrome/file-problem';
import { ViewOnly } from './chrome/view-only';
import { mimeFromExt, resolveMime } from './lib/mime';
import { basename } from './lib/path';
import { useFolderRefused } from './lib/folder-refused';
import { recordViewerOpen, type ViewerRecentSource } from './lib/recents';
import type { Unsaved } from './lib/unsaved-page';
import { AudioView } from './renderers/audio-view';
import { CsvView } from './renderers/csv-view';
import { HtmlFrame } from './renderers/html-frame';
import { ImageView } from './renderers/image-view';
import { JsonView } from './renderers/json-view';
import { MarkdownView } from './renderers/markdown-view';
import { PenView } from './renderers/pen-view';
import { UnknownView } from './renderers/unknown-view';
import { VideoView } from './renderers/video-view';

// Heavy renderers — code-split out of the main bundle. Each pulls a
// chunky dep (shiki ~300KB, react-pdf ~500KB, xlsx ~400KB) that most
// sessions never touch. Default-export shims live alongside each
// renderer so React.lazy can pick them up without touching the named
// export consumers elsewhere.
// Exported (in addition to lazy-loaded) so `auto-router.test.ts` can assert
// `pickRenderer` returns the exact same reference — otherwise these three
// have no externally-visible identity to compare against.
export const CodeView = lazy(() =>
	import('./renderers/code-view').then((m) => ({ default: m.CodeView }))
);
export const PdfView = lazy(() =>
	import('./renderers/pdf-view').then((m) => ({ default: m.PdfView }))
);
export const DocxView = lazy(() =>
	import('./renderers/docx-view').then((m) => ({ default: m.DocxView }))
);
export const XlsxView = lazy(() =>
	import('./renderers/xlsx-view').then((m) => ({ default: m.XlsxView }))
);

interface ViewerRouterProps {
	path: string;
	/** Source for the recents log. Defaults to 'pane' since the side pane is
	 *  the primary surface today. */
	source?: ViewerRecentSource;
	/** Hide the filename header bar (when the host wants to render its own). */
	chromeless?: boolean;
	/** For an HTML page: text to show in place of the saved file's. */
	unsaved?: Unsaved | null;
	/** Forwarded to renderers that opt into iyke iframe bridging (HtmlFrame). */
	paneId?: string;
	/** Enable in-place editing for the text renderers (Markdown, Code, JSON,
	 *  CSV — plans/file-editing F1). Defaults false so thumbnails/embeds stay
	 *  read-only. */
	editable?: boolean;
	line?: number;
	col?: number;
}

type Renderer = React.ComponentType<{ path: string }>;

/** Image formats WebKit/Chromium webviews can't draw — straight to the plate. */
const UNSUPPORTED_IMAGE_EXT = /\.(heic|heif|tiff?)$/i;

export function isUnsupportedImage(path: string): boolean {
	return UNSUPPORTED_IMAGE_EXT.test(path);
}

export function UnsupportedImageView({ path }: { path: string }) {
	return (
		<CannotShow path={path} title="Ikenga can’t show HEIC and TIFF pictures" text={null} />
	);
}

const UNSUPPORTED_OFFICE_EXT = /\.(doc|pptx?|odt)$/i;

export function isUnsupportedOffice(path: string): boolean {
	return UNSUPPORTED_OFFICE_EXT.test(path);
}

export function UnsupportedOfficeView({ path }: { path: string }) {
	return (
		<CannotShow
			path={path}
			title="Ikenga can’t show this kind of document"
			text="Of Word it shows .docx, not the older .doc. PowerPoint and OpenDocument aren’t shown."
		/>
	);
}

/** Exported for `auto-router.test.ts` — mime/extension → renderer is pure
 *  dispatch logic and the highest-risk part of a router change (a
 *  mis-ordered branch silently mis-routes a whole file class). */
export function pickRenderer(mime: string, path: string): Renderer {
	const lower = path.toLowerCase();
	if (mime === 'text/html' || lower.endsWith('.html') || lower.endsWith('.htm')) return HtmlFrame;
	if (mime === 'application/pdf' || lower.endsWith('.pdf')) return PdfView;
	// .svg is image/* but renders best as a regular image; HTML frame would also
	// work but the image viewer's zoom/pan is friendlier.
	if (isUnsupportedImage(path)) return UnsupportedImageView;
	if (mime.startsWith('image/')) return ImageView;
	if (mime.startsWith('video/')) return VideoView;
	if (mime.startsWith('audio/')) return AudioView;
	if (lower.endsWith('.docx')) return DocxView;
	if (isUnsupportedOffice(path)) return UnsupportedOfficeView;
	if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) return XlsxView;
	if (lower.endsWith('.pen')) return PenView;
	if (mime === 'text/markdown' || lower.endsWith('.md') || lower.endsWith('.mdx'))
		return MarkdownView;
	// JSON Lines is many JSON documents, one per line — not a single tree, so
	// it stays in CodeView (checked first: it shares `application/json` with
	// `.json` in the extension table). A lone `.json`/`.json5` (or a resolved
	// `application/json` mime) gets the collapsible tree.
	if (lower.endsWith('.jsonl')) return CodeView;
	if (mime === 'application/json' || lower.endsWith('.json') || lower.endsWith('.json5'))
		return JsonView;
	if (
		mime === 'text/csv' ||
		mime === 'text/tab-separated-values' ||
		lower.endsWith('.csv') ||
		lower.endsWith('.tsv')
	)
		return CsvView;
	if (
		mime.startsWith('text/') ||
		mime === 'application/yaml' ||
		mime === 'application/toml' ||
		mime === 'application/xml'
	)
		return CodeView;
	return UnknownView;
}

const EDITABLE: ReadonlySet<unknown> = new Set([MarkdownView, CodeView, JsonView, CsvView]);

/** Auto-router that dispatches to the right renderer for `path`. Hybrid MIME
 * detection (sync extension lookup → fs_mime fallback) keeps the first paint
 * cheap for known types. */
export function ViewerRouter({
	path,
	source = 'pane',
	chromeless,
	paneId,
	unsaved,
	editable,
	line,
	col,
}: ViewerRouterProps) {
	// A relative path in a browser session would be resolved by the daemon
	// against its own working directory, which is not the reader's. Say so,
	// instead of surfacing a raw "path does not exist" for a file that lives
	// somewhere else. Inside a project-scope share the daemon joins a relative
	// path to the shared root, so the notice stays out of the way there.
	const relativeInRemote = relativePathBlocked(path, isRemoteWebSession(), currentShare());

	// Synchronous first-pass — known extensions render immediately.
	const initialMime = useMemo(() => mimeFromExt(path), [path]);
	const [mime, setMime] = useState<string | null>(initialMime ?? null);

	useEffect(() => {
		const fromExt = mimeFromExt(path);
		if (fromExt) {
			setMime(fromExt);
			return;
		}
		// Unknown extension — ask Rust.
		let cancelled = false;
		setMime(null);
		resolveMime(path).then((m) => {
			if (!cancelled) setMime(m);
		});
		return () => {
			cancelled = true;
		};
	}, [path]);

	// Record into viewer_recents on every (path, mime) pair we settle on. Best
	// effort — the table just powers a UX list.
	useEffect(() => {
		if (mime === null) return;
		void recordViewerOpen(path, mime, source);
	}, [path, mime, source]);

	const refused = useFolderRefused(path);

	if (relativeInRemote) {
		return <RelativePathNotice path={path} />;
	}
	if (refused) return <FolderRefused folder={refused} />;

	if (mime === null) {
		return (
			<div className="flex h-full items-center justify-center text-xs text-muted-foreground">
				<Loader2 className="mr-2 h-4 w-4 animate-spin" /> Detecting type…
			</div>
		);
	}

	const Renderer = pickRenderer(mime, path);
	// A read-only share member gets the plain rendered view: no Edit, no toolbar.
	const canEdit = Boolean(editable) && !isReadOnlyShare();
	const viewOnly = Boolean(editable) && !canEdit && EDITABLE.has(Renderer);

	// Suspense fence for the lazy-loaded heavyweights (code/pdf/xlsx).
	// Eager renderers wrap through it cleanly — Suspense is a no-op when
	// nothing inside it suspends. HtmlFrame gets paneId so it can register
	// with iyke; other renderers don't need it.
	const shown = (
		<Suspense fallback={<RendererLoading />}>
			{Renderer === HtmlFrame ? (
				<HtmlFrame path={path} paneId={paneId} chromeless={chromeless} unsaved={unsaved} />
			) : Renderer === MarkdownView ? (
				<MarkdownView path={path} editable={canEdit} paneId={paneId} line={line} col={col} />
			) : Renderer === CodeView ? (
				<CodeView path={path} editable={canEdit} paneId={paneId} line={line} col={col} />
			) : Renderer === JsonView ? (
				<JsonView path={path} editable={canEdit} paneId={paneId} line={line} col={col} />
			) : Renderer === CsvView ? (
				<CsvView path={path} editable={canEdit} paneId={paneId} line={line} col={col} />
			) : (
				<Renderer path={path} />
			)}
		</Suspense>
	);
	const body = viewOnly ? (
		<div className="flex h-full flex-col">
			<div className="min-h-0 flex-1">{shown}</div>
			<ViewOnly />
		</div>
	) : (
		shown
	);

	if (chromeless) {
		return body;
	}

	return (
		<div className="flex h-full w-full flex-col">
			<div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/20 px-4 py-2 text-xs">
				<FileText className="h-3.5 w-3.5 text-muted-foreground" />
				<span className="truncate font-medium text-foreground" title={path}>
					{basename(path)}
				</span>
				<span className="truncate text-muted-foreground" title={path}>
					— {path}
				</span>
				<span className="ml-auto font-mono text-[10px] text-muted-foreground">{mime}</span>
			</div>
			<div className="min-h-0 flex-1">{body}</div>
		</div>
	);
}

/**
 * Whether a relative `path` cannot be opened in this session (the notice
 * shows). True in a browser session whose daemon would resolve it against its
 * own working directory: an own session, or an artifact-scope share (one
 * file; the daemon has no root to join to). False in a project-scope share,
 * where the daemon resolves a relative path inside the shared project.
 */
export function relativePathBlocked(
	path: string,
	remote: boolean,
	share: Pick<ShareSelection, 'scope'> | null
): boolean {
	if (!remote || isAbsoluteViewerPath(path)) return false;
	if (share && share.scope === 'project') return false;
	return true;
}

/** POSIX or Windows-drive absolute, or `~/`. Anything else is relative. */
export function isAbsoluteViewerPath(p: string): boolean {
	return p.startsWith('/') || p.startsWith('~') || /^[a-zA-Z]:[\\/]/.test(p);
}

function RelativePathNotice({ path }: { path: string }) {
	return (
		<div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
			<div className="font-medium text-foreground">Can't open a relative path here</div>
			<div className="break-all font-mono">{path}</div>
			<div className="max-w-sm">
				This server can't tell which folder that path is relative to. Open the file from the Files
				panel, or use its full path. If it is in a folder that isn't listed, add that folder under
				Settings › Projects › Extra roots.
			</div>
		</div>
	);
}

function RendererLoading() {
	return (
		<div className="flex h-full items-center justify-center text-xs text-muted-foreground">
			<Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading viewer…
		</div>
	);
}
