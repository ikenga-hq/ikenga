// Files in a conversation: pictures and video as a grid, audio with a small
// player, everything else as rows (docs/chat/design/README.md, "Images, video
// and documents"). Nothing plays by itself and nothing is cropped.

import {
	Download,
	File as FileIcon,
	FileQuestion,
	FileSpreadsheet,
	Film,
	Image as ImageIcon,
	Music,
	PanelsTopLeft,
	Play,
} from 'lucide-react';
import { memo, useEffect, useState } from 'react';

import { downloadLabel } from '@/viewer/chrome/download-file';
import {
	describeFile,
	downloadSessionFile,
	fileBytes,
	GONE,
	isGone,
	kindOf,
	whyNotShown,
} from './file-kinds';
import type { SessionFile } from './files';
import { shortPath } from './text';
import { useTimeline } from './timeline-context';

const keyOf = (f: SessionFile) => f.attachmentId ?? f.path;

function Icon({ file, size = 16 }: { file: SessionFile; size?: number }) {
	const kind = kindOf(file);
	const Mark = file.mime.startsWith('image/')
		? ImageIcon
		: file.mime.startsWith('video/')
			? Film
			: file.mime.startsWith('audio/')
				? Music
				: kind === 'none'
					? FileQuestion
					: /\.(csv|tsv|xlsx?)$/i.test(file.name)
						? FileSpreadsheet
						: /\.html?$/i.test(file.name)
							? PanelsTopLeft
							: FileIcon;
	return <Mark size={size} aria-hidden />;
}

/** Cut a long name in the middle, so its ending stays. */
export function MiddleCut({ text }: { text: string }) {
	if (text.length <= 16) return <>{text}</>;
	return (
		<span className="tl-mid">
			<span>{text.slice(0, -11)}</span>
			<span>{text.slice(-11)}</span>
		</span>
	);
}

type Loaded = { url: string } | { why: string } | null;

/** The file as an address this page can draw, while mounted. */
export function useFileUrl(sessionId: string, file: SessionFile, wanted = true): Loaded {
	const [state, setState] = useState<Loaded>(null);
	useEffect(() => {
		if (!wanted) return;
		let url: string | null = null;
		let left = false;
		setState(null);
		fileBytes(sessionId, file).then(
			(blob) => {
				if (left) return;
				// The type is the server's, not whatever the bytes claim.
				url = URL.createObjectURL(new Blob([blob], { type: file.mime }));
				setState({ url });
			},
			(e) => {
				if (!left) setState({ why: isGone(e) ? GONE : 'Couldn’t be loaded.' });
			}
		);
		return () => {
			left = true;
			if (url) URL.revokeObjectURL(url);
		};
	}, [sessionId, file, wanted]);
	return state;
}

function Picture({ file, small = false }: { file: SessionFile; small?: boolean }) {
	const { sessionId } = useTimeline();
	const got = useFileUrl(sessionId, file);
	const [broken, setBroken] = useState(false);
	const why = got && 'why' in got ? got.why : broken ? 'Couldn’t be shown.' : null;
	if (why) return small ? <Icon file={file} size={18} /> : <span>{why}</span>;
	return got && 'url' in got ? <img src={got.url} alt="" onError={() => setBroken(true)} /> : null;
}

function MediaGrid({ files }: { files: SessionFile[] }) {
	const { openFiles } = useTimeline();
	const shown = files.slice(0, 4);
	return (
		<ul className="tl-pics" data-n={shown.length}>
			{shown.map((f, i) => {
				const more = i === 3 && files.length > 4;
				const kind = kindOf(f) === 'video' ? 'video' : 'picture';
				return (
					<li key={keyOf(f)}>
						<button
							type="button"
							className="tl-pic"
							onClick={() => openFiles(files, i)}
							aria-label={
								more
									? `View all ${files.length} files, starting at ${f.name}`
									: `Open ${kind} ${f.name}`
							}
						>
							<span className="tl-im">
								{kind === 'video' ? (
									<span className="tl-play">
										<Play size={22} aria-hidden />
									</span>
								) : (
									<Picture file={f} />
								)}
								{more && <span className="tl-plus">+{files.length - 3} more</span>}
							</span>
							<span className="tl-cap tl-mono">
								{more ? `View all ${files.length}` : <MiddleCut text={f.name} />}
							</span>
						</button>
					</li>
				);
			})}
		</ul>
	);
}

function DownloadButton({ file, icon = false }: { file: SessionFile; icon?: boolean }) {
	const { sessionId } = useTimeline();
	const label = file.attachmentId === null ? downloadLabel() : 'Download';
	return (
		<button
			type="button"
			className={icon ? 'tl-btn ghost ico' : 'tl-btn'}
			onClick={() => void downloadSessionFile(sessionId, file)}
			aria-label={`${label}: ${file.name}`}
			title={icon ? label : undefined}
		>
			{icon ? <Download size={16} aria-hidden /> : label}
		</button>
	);
}

function AudioCard({ file }: { file: SessionFile }) {
	const { sessionId } = useTimeline();
	const [wanted, want] = useState(false);
	const got = useFileUrl(sessionId, file, wanted);
	return (
		<div className="tl-box tl-files tl-audio">
			<div className="tl-file">
				<Icon file={file} />
				<div>
					<b>{file.name}</b>
					<small>{describeFile(file)}</small>
					{got && 'why' in got && <em role="status">{got.why}</em>}
				</div>
				{!got && (
					<button
						type="button"
						className="tl-btn"
						disabled={wanted}
						onClick={() => want(true)}
						aria-label={`Play ${file.name}`}
					>
						<Play size={14} aria-hidden /> Play
					</button>
				)}
				<DownloadButton file={file} icon />
			</div>
			{/* It plays because someone pressed Play. */}
			{got && 'url' in got && (
				// biome-ignore lint/a11y/useMediaCaption: a file someone's agent made; there are no captions to offer.
				<audio controls autoPlay src={got.url} aria-label={file.name} />
			)}
		</div>
	);
}

function FileRows({ files }: { files: SessionFile[] }) {
	const { openFiles, cwd } = useTimeline();
	const can = files.filter((f) => !whyNotShown(f));
	return (
		<ul className="tl-box tl-files">
			{files.map((f) => {
				const why = whyNotShown(f);
				const path = shortPath(f.path, cwd);
				return (
					<li key={keyOf(f)} className="tl-file">
						<Icon file={f} />
						<div>
							<b>{f.name}</b>
							{f.attachmentId === null && path !== f.name && (
								<small className="tl-mono" title={f.path}>
									<MiddleCut text={path} />
								</small>
							)}
							<small>{describeFile(f)}</small>
							{why && <em>{why}</em>}
						</div>
						{why ? (
							<DownloadButton file={f} />
						) : (
							<button
								type="button"
								className="tl-btn"
								onClick={() => openFiles(can, can.indexOf(f))}
								aria-label={`Open ${f.name}`}
							>
								Open
							</button>
						)}
					</li>
				);
			})}
		</ul>
	);
}

/** Files that came together, each shown the way its type calls for. */
export const FileGroup = memo(function FileGroup({ files }: { files: SessionFile[] }) {
	const pictures = files.filter((f) => /^(image|video)$/.test(kindOf(f)));
	const audio = files.filter((f) => kindOf(f) === 'audio');
	const rest = files.filter((f) => /^(document|none)$/.test(kindOf(f)));
	return (
		<div className="tl-stack">
			{pictures.length > 0 && <MediaGrid files={pictures} />}
			{rest.length > 0 && <FileRows files={rest} />}
			{audio.map((f) => (
				<AudioCard key={keyOf(f)} file={f} />
			))}
		</div>
	);
});

/** What a message carried. */
export function SentFiles({ files }: { files: SessionFile[] }) {
	const { openFiles } = useTimeline();
	return (
		<ul className="tl-atts" aria-label="Attachments">
			{files.map((f, i) => (
				<li key={keyOf(f)}>
					<button
						type="button"
						className="tl-chip"
						onClick={() => openFiles(files, i)}
						aria-label={`Open ${f.name}, ${describeFile(f)}`}
					>
						<span className="tn">
							{kindOf(f) === 'image' ? <Picture file={f} small /> : <Icon file={f} size={18} />}
						</span>
						<span className="tx">
							<b>
								<MiddleCut text={f.name} />
							</b>
							<small>{describeFile(f)}</small>
						</span>
					</button>
				</li>
			))}
		</ul>
	);
}
