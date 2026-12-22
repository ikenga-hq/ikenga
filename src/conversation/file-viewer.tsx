// Looks at a conversation's files one at a time, with the app's own viewers
// (`src/viewer/`). Over the conversation when nothing else can show them.

import { ArrowLeft, ArrowRight, Download, X, ZoomIn, ZoomOut } from 'lucide-react';
import { type ReactNode, Suspense, useEffect, useMemo, useRef, useState } from 'react';

import { CodeView, pickRenderer, ViewerRouter } from '@/viewer/auto-router';
import { downloadLabel } from '@/viewer/chrome/download-file';
import { lendFile } from '@/viewer/lib/read-file';
import './conversation.css';
import {
	describeFile,
	downloadSessionFile,
	fileBytes,
	kindOf,
	whyFailed,
	whyNotShown,
} from './file-kinds';
import type { SessionFile } from './files';
import { useFileUrl } from './media';

function Message({ children }: { children: ReactNode }) {
	return (
		<div className="tl-vmsg" role="status">
			{children}
		</div>
	);
}

function Media({ sessionId, file }: { sessionId: string; file: SessionFile }) {
	const got = useFileUrl(sessionId, file);
	if (!got) return <Message>Loading</Message>;
	if ('why' in got) return <Message>{got.why}</Message>;
	return file.mime.startsWith('video/') ? (
		// biome-ignore lint/a11y/useMediaCaption: a file someone attached; there are no captions to offer.
		<video controls src={got.url} aria-label={file.name} />
	) : (
		// biome-ignore lint/a11y/useMediaCaption: as above.
		<audio controls src={got.url} aria-label={file.name} />
	);
}

/** The whole picture first, however large; then closer. */
function Picture({
	sessionId,
	file,
	zoom,
}: {
	sessionId: string;
	file: SessionFile;
	zoom: number;
}) {
	const got = useFileUrl(sessionId, file);
	const [broken, setBroken] = useState(false);
	if (!got) return <Message>Loading</Message>;
	if ('why' in got || broken) {
		return <Message>{'why' in got ? got.why : 'This picture couldn’t be shown.'}</Message>;
	}
	return (
		<div className="tl-vpic" style={{ width: `${zoom * 100}%`, height: `${zoom * 100}%` }}>
			<img src={got.url} alt={file.name} onError={() => setBroken(true)} />
		</div>
	);
}

/** An attachment is outside every project, where the viewers can't read, so
 *  its bytes are fetched first and lent to them. */
function Attachment({ sessionId, file }: { sessionId: string; file: SessionFile }) {
	const [state, setState] = useState<'loading' | 'ready' | { why: string }>('loading');
	useEffect(() => {
		let left = false;
		let end: (() => void) | undefined;
		setState('loading');
		fileBytes(sessionId, file)
			.then((blob) => blob.arrayBuffer())
			.then(
				(buffer) => {
					if (left) return;
					const bytes = new Uint8Array(buffer) as unknown as number[];
					end = lendFile(file.path, async () => ({ bytes, mime: file.mime }));
					setState('ready');
				},
				(e) => {
					if (!left) setState({ why: whyFailed(e, file) });
				}
			);
		return () => {
			left = true;
			end?.();
		};
	}, [sessionId, file]);
	const View = useMemo(() => {
		// A page someone attached is shown as text: running it needs a folder
		// the page server knows.
		const page = file.mime === 'text/html' || /\.html?$/i.test(file.name);
		return page ? CodeView : pickRenderer(file.mime, file.name);
	}, [file]);
	if (state === 'loading') return <Message>Loading</Message>;
	if (state !== 'ready') return <Message>{state.why}</Message>;
	return <View path={file.path} />;
}

export function FileViewer({
	sessionId,
	files,
	index,
	touch = false,
	onIndex,
	onClose,
	onMention,
}: {
	sessionId: string;
	files: SessionFile[];
	index: number;
	touch?: boolean;
	onIndex: (index: number) => void;
	onClose: () => void;
	/** Add the file to the message being written. Absent when there is none. */
	onMention?: (file: SessionFile) => void;
}) {
	const root = useRef<HTMLElement>(null);
	const file = files[index];
	const many = files.length > 1;
	const [zoom, setZoom] = useState(1);
	const closer = (by: number) => setZoom((z) => Math.min(4, Math.max(1, z + by)));

	useEffect(() => root.current?.focus({ preventScroll: true }), []);

	const go = (to: number) => {
		if (to < 0 || to >= files.length) return;
		setZoom(1);
		onIndex(to);
	};

	if (!file) return null;
	const why = whyNotShown(file);
	const kind = kindOf(file);
	const download = file.attachmentId === null ? downloadLabel() : 'Download';
	const close = (
		<button
			type="button"
			className="tl-btn ghost ico"
			onClick={onClose}
			aria-label={`Close ${file.name}`}
		>
			{touch ? <ArrowLeft size={20} aria-hidden /> : <X size={16} aria-hidden />}
		</button>
	);
	const flip = many && (
		<span className="tl-flip">
			<button
				type="button"
				className="tl-btn ghost ico"
				disabled={index === 0}
				onClick={() => go(index - 1)}
				aria-label="Previous file"
			>
				<ArrowLeft size={16} aria-hidden />
			</button>
			<span aria-live="polite">
				{index + 1} of {files.length}
			</span>
			<button
				type="button"
				className="tl-btn ghost ico"
				disabled={index === files.length - 1}
				onClick={() => go(index + 1)}
				aria-label="Next file"
			>
				<ArrowRight size={16} aria-hidden />
			</button>
		</span>
	);
	const mention = onMention && file.attachmentId === null && (
		<button type="button" className="tl-btn" onClick={() => onMention(file)}>
			Mention
		</button>
	);
	return (
		<section
			ref={root}
			className="tl-viewer"
			role="dialog"
			aria-label={file.name}
			tabIndex={-1}
			onKeyDown={(e) => {
				if (e.altKey || e.metaKey || e.ctrlKey || e.defaultPrevented) return;
				if (e.key === 'Escape') {
					e.preventDefault();
					e.stopPropagation();
					onClose();
				}
				// Arrows inside a player or a text field are theirs.
				const at = e.target as HTMLElement;
				if (/^(INPUT|TEXTAREA|VIDEO|AUDIO|SELECT)$/.test(at.tagName)) return;
				if (e.key === 'ArrowLeft') go(index - 1);
				if (e.key === 'ArrowRight') go(index + 1);
				if (kind === 'image' && (e.key === '+' || e.key === '=')) closer(1);
				if (kind === 'image' && e.key === '-') closer(-1);
			}}
		>
			<header className="tl-head">
				{touch && close}
				<div className="tl-ti" title={file.path}>
					<h2>{file.name}</h2>
					<p>{describeFile(file)}</p>
				</div>
				{!touch && flip}
				{!touch && mention}
				{kind === 'image' && !touch && (
					<span className="tl-flip">
						<button
							type="button"
							className="tl-btn ghost ico"
							disabled={zoom === 1}
							onClick={() => closer(-1)}
							aria-label="Zoom out"
						>
							<ZoomOut size={16} aria-hidden />
						</button>
						<span aria-live="polite">{zoom * 100}%</span>
						<button
							type="button"
							className="tl-btn ghost ico"
							disabled={zoom === 4}
							onClick={() => closer(1)}
							aria-label="Zoom in"
						>
							<ZoomIn size={16} aria-hidden />
						</button>
					</span>
				)}
				<button
					type="button"
					className="tl-btn ghost ico"
					onClick={() => void downloadSessionFile(sessionId, file)}
					aria-label={`${download}: ${file.name}`}
					title={download}
				>
					<Download size={16} aria-hidden />
				</button>
				{!touch && close}
			</header>
			<div className="tl-vbody" key={file.attachmentId ?? file.path}>
				<Suspense fallback={<Message>Loading</Message>}>
					{why ? (
						<Message>
							<p>{why}</p>
							<button
								type="button"
								className="tl-btn"
								onClick={() => void downloadSessionFile(sessionId, file)}
							>
								{download}
							</button>
						</Message>
					) : kind === 'image' ? (
						<Picture sessionId={sessionId} file={file} zoom={zoom} />
					) : file.attachmentId === null ? (
						<ViewerRouter path={file.path} chromeless />
					) : kind === 'video' || kind === 'audio' ? (
						<Media sessionId={sessionId} file={file} />
					) : (
						<Attachment sessionId={sessionId} file={file} />
					)}
				</Suspense>
			</div>
			{touch && (flip || mention) && (
				<footer className="tl-vfoot">
					{flip}
					{mention}
				</footer>
			)}
		</section>
	);
}
