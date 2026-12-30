// The one page for a file that can't be shown: what is the matter, what can be done,
// and for a report, what the system said.

import { Children, type ReactNode, useEffect } from 'react';
import { PanelButton } from '@/components/ui/panel-button';
import { sizeText as exact } from '@/lib/work-lists/words';
import type { FileProblem as Problem } from '../lib/file-problem';
import { basename, extname } from '../lib/path';
import { FS_PREVIEW_MAX_BYTES } from '../lib/preview-cap';
import { downloadLabel, useDownloadFile } from './download-file';

const sizeText = (n: number) => exact(n).replace('.0 ', ' ');

/** What a file with this name would be, for "it isn't one after all". */
function kindOf(path: string): string {
	const ext = extname(path).slice(1);
	if (ext === 'pdf') return 'a PDF';
	if (/^(xlsx?|docx)$/.test(ext)) return ext.startsWith('x') ? 'an Excel file' : 'a Word file';
	if (/^(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/.test(ext)) return 'a picture';
	if (/^(mp4|webm|mov|mkv)$/.test(ext)) return 'a video this can play';
	if (/^(mp3|wav|ogg|flac|m4a|aac)$/.test(ext)) return 'a sound this can play';
	return 'what its name says';
}

function words(path: string, p: Problem): { title: string; text: ReactNode } {
	const size = p.size === undefined ? null : sizeText(p.size);
	switch (p.kind) {
		case 'too-large':
			return {
				title: 'Too large to preview',
				text: `${size ? `It is ${size}. ` : ''}The limit is ${sizeText(FS_PREVIEW_MAX_BYTES)}.`,
			};
		case 'online-only':
			return {
				title: 'This file isn’t on this computer',
				text: `A sync service like OneDrive keeps it online. Opening it here downloads it${size ? ` (${size})` : ''}.`,
			};
		case 'cloud-away':
			return {
				title: 'This file couldn’t be downloaded',
				text: 'It is kept online, and the sync service didn’t bring it. Check that the service is running and that you are online.',
			};
		case 'in-use':
			return {
				title: 'Another program is using this file',
				text: 'Close it there, then try again.',
			};
		case 'denied':
			return {
				title: 'Ikenga isn’t allowed to read this file',
				text: 'The system refuses it. Its permissions say who may open it.',
			};
		case 'drive-away':
			return {
				title: p.drive ? `${p.drive} isn’t connected` : 'The drive isn’t connected',
				text: 'The file is on a drive or a server that can’t be reached right now.',
			};
		case 'link-away':
			return {
				title: 'This is a link to another computer',
				text: `${p.to ? `It leads to ${p.to}. ` : ''}Ikenga doesn’t follow it. To work there, add that folder as a project.`,
			};
		case 'gone':
			return { title: 'This file isn’t there', text: 'It may have been moved, renamed or deleted.' };
		case 'no-answer':
			return {
				title: 'Ikenga doesn’t answer',
				text: 'You may be offline, or it is starting again.',
			};
		case 'empty':
			return { title: 'This file is empty', text: null };
		case 'not-text':
			return {
				title: 'This doesn’t look like text',
				text: 'Shown as text, it would be mostly signs without a meaning.',
			};
		case 'locked':
			return {
				title: 'This file is locked with a password',
				text: 'It can’t be opened here. Another app can ask you for the password.',
			};
		case 'broken':
			return {
				title: 'This file can’t be shown',
				text: `It is damaged, or it isn’t ${kindOf(path)}.`,
			};
		default:
			return { title: 'Couldn’t read this file', text: null };
	}
}

/** Another look may help. */
const AGAIN: ReadonlySet<Problem['kind']> = new Set([
	'cloud-away',
	'in-use',
	'denied',
	'drive-away',
	'gone',
	'no-answer',
	'other',
]);
/** Another app has no more luck. */
const NOT_ELSEWHERE: ReadonlySet<Problem['kind']> = new Set([
	'online-only',
	'cloud-away',
	'drive-away',
	'link-away',
	'gone',
	'no-answer',
	'empty',
]);

export function FileProblem({
	path,
	problem,
	onRetry,
	onOpen,
}: {
	path: string;
	problem: Problem;
	onRetry?: () => void;
	/** Show it all the same: download it, or as text. */
	onOpen?: () => void;
}) {
	const { title, text } = words(path, problem);
	const { kind, detail } = problem;
	// Back online: nobody has to press anything.
	useEffect(() => {
		if (kind !== 'no-answer' || !onRetry) return;
		window.addEventListener('online', onRetry);
		return () => window.removeEventListener('online', onRetry);
	}, [kind, onRetry]);
	return (
		<PlateBody
			state={kind}
			path={path}
			title={title}
			text={text}
			elsewhere={!NOT_ELSEWHERE.has(kind)}
			detail={detail}
		>
			{onOpen && (
				<PanelButton kind="outline" onClick={onOpen}>
					{kind === 'online-only' ? 'Download and open' : 'Show it anyway'}
				</PanelButton>
			)}
			{onRetry && AGAIN.has(kind) && (
				<PanelButton kind="outline" onClick={onRetry}>
					Try again
				</PanelButton>
			)}
		</PlateBody>
	);
}

/** A kind of file nothing here can show. */
export function CannotShow({ path, title, text }: { path: string; title: string; text: ReactNode }) {
	return <PlateBody state="cannot-show" path={path} title={title} text={text} elsewhere />;
}

function PlateBody({
	state,
	path,
	title,
	text,
	elsewhere,
	detail,
	children,
}: {
	state: string;
	path: string;
	title: string;
	text: ReactNode;
	elsewhere: boolean;
	detail?: string;
	children?: ReactNode;
}) {
	const { busy, run } = useDownloadFile(path);
	return (
		<section
			aria-label={basename(path)}
			data-file-problem={state}
			className="flex h-full flex-col items-start justify-center gap-3 overflow-auto p-4"
		>
			<div role="status" className="flex max-w-prose flex-col gap-1">
				<h2 className="text-[13px] font-medium text-foreground">{title}</h2>
				{text && <p className="text-[13px] text-muted-foreground">{text}</p>}
			</div>
			<div className="flex w-full flex-wrap items-center gap-2">
				{children}
				{elsewhere && (
					<PanelButton kind={Children.toArray(children).length > 0 ? 'quiet' : 'outline'} aria-disabled={busy} onClick={() => void run()}>
						{downloadLabel()}
					</PanelButton>
				)}
			</div>
			{detail && (
				<details className="max-w-full text-xs text-muted-foreground">
					<summary className="w-fit cursor-pointer rounded-[var(--radius-sm)] outline-none focus-visible:ring-2 focus-visible:ring-ring">
						Details
					</summary>
					<p className="select-text pt-1 font-mono [overflow-wrap:anywhere]">{detail}</p>
				</details>
			)}
		</section>
	);
}
