// Attaching files in the composer: the list, the button, and dropping them
// (docs/chat/design/README.md, "Images, video and documents").
import { Camera, File as FileIcon, Image as ImageIcon, Paperclip, X } from 'lucide-react';
import { type RefObject, useEffect, useRef, useState } from 'react';

import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/components/ui/utils';
import { OS_FILE_DROP_EVENT, type OsFileDropDetail } from '@/lib/dnd/os-file-drop';
import type { DraftFile } from './drafts';
import { Btn } from './parts';
import { useSheet } from './use-sheet';

function sizeText(bytes: number): string {
	if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AttachmentList({
	files,
	onRemove,
}: {
	files: DraftFile[];
	onRemove: (key: string, index: number) => void;
}) {
	return (
		<ul className="cvw-atts" aria-label="Attachments">
			{files.map((f, i) => (
				<li key={f.key} className={cn(f.status === 'refused' && 'bad')}>
					<span className="thumb">
						{f.preview && f.status !== 'refused' ? (
							<img src={f.preview} alt="" />
						) : (
							<FileIcon aria-hidden="true" />
						)}
					</span>
					<span className="what">
						<b title={f.name}>{f.name}</b>
						<small>
							{f.status === 'refused'
								? f.reason
								: f.status === 'uploading'
									? `${Math.round(f.progress * 100)}% of ${sizeText(f.size)}`
									: sizeText(f.size)}
						</small>
						{f.status === 'uploading' && (
							<progress aria-label={`Uploading ${f.name}`} max={1} value={f.progress} />
						)}
					</span>
					<Btn look="icon" aria-label={`Remove ${f.name}`} onClick={() => onRemove(f.key, i)}>
						<X aria-hidden="true" />
					</Btn>
				</li>
			))}
		</ul>
	);
}

export function AttachButton({
	touch,
	disabled,
	onFiles,
}: {
	touch: boolean;
	disabled: boolean;
	onFiles: (files: File[]) => void;
}) {
	const sheet = useSheet(touch);
	const camera = useRef<HTMLInputElement>(null);
	const media = useRef<HTMLInputElement>(null);
	const any = useRef<HTMLInputElement>(null);
	const input = {
		type: 'file',
		hidden: true,
		onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
			onFiles([...(e.target.files ?? [])]);
			// So the same file can be chosen again.
			e.target.value = '';
		},
	};
	return (
		<>
			<input ref={any} {...input} multiple data-attach="any" />
			{touch ? (
				<>
					<input ref={camera} {...input} accept="image/*" capture="environment" />
					<input ref={media} {...input} accept="image/*,video/*" multiple />
					<DropdownMenu {...sheet.menu}>
						<DropdownMenuTrigger asChild disabled={disabled} {...sheet.trigger}>
							<Btn look="icon" aria-label="Attach files">
								<Paperclip aria-hidden="true" />
							</Btn>
						</DropdownMenuTrigger>
						<DropdownMenuContent className="cvw-menu cvw-touch" side="top" align="start">
							<DropdownMenuItem onSelect={() => camera.current?.click()}>
								<Camera aria-hidden="true" />
								Take a photo
							</DropdownMenuItem>
							<DropdownMenuItem onSelect={() => media.current?.click()}>
								<ImageIcon aria-hidden="true" />
								Choose photos or videos
							</DropdownMenuItem>
							<DropdownMenuItem onSelect={() => any.current?.click()}>
								<FileIcon aria-hidden="true" />
								Choose files
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				</>
			) : (
				<Btn
					look="icon"
					off={disabled}
					aria-label="Attach files"
					title="Attach files"
					onClick={() => any.current?.click()}
				>
					<Paperclip aria-hidden="true" />
				</Btn>
			)}
		</>
	);
}

/** Take files dropped anywhere on the element around `inside`: the whole
 *  conversation, not only the box. Shows where they would go. */
export function DropArea({
	inside,
	enabled,
	onFiles,
	onFolder,
	onPaths,
}: {
	inside: RefObject<HTMLElement | null>;
	enabled: boolean;
	onFiles: (files: File[]) => void;
	onFolder: (name: string) => void;
	onPaths: (paths: string[]) => void;
}) {
	const [over, setOver] = useState<DOMRect | null>(null);
	const latest = useRef({ onFiles, onFolder, onPaths });
	latest.current = { onFiles, onFolder, onPaths };

	useEffect(() => {
		const area = inside.current?.parentElement;
		if (!area || !enabled) return;
		const carriesFiles = (e: DragEvent) => Boolean(e.dataTransfer?.types.includes('Files'));
		const onOver = (e: DragEvent) => {
			if (!carriesFiles(e)) return;
			e.preventDefault();
			setOver((was) => was ?? area.getBoundingClientRect());
		};
		const onLeave = (e: DragEvent) => {
			if (!area.contains(e.relatedTarget as Node | null)) setOver(null);
		};
		const onDrop = (e: DragEvent) => {
			if (!carriesFiles(e)) return;
			e.preventDefault();
			setOver(null);
			const files: File[] = [];
			for (const item of e.dataTransfer?.items ?? []) {
				if (item.kind !== 'file') continue;
				const entry = item.webkitGetAsEntry?.();
				const file = item.getAsFile();
				if (entry?.isDirectory) latest.current.onFolder(entry.name);
				else if (file) files.push(file);
			}
			latest.current.onFiles(files);
		};
		const onNative = (e: Event) =>
			latest.current.onPaths((e as CustomEvent<OsFileDropDetail>).detail.paths);

		area.addEventListener('dragover', onOver);
		area.addEventListener('dragleave', onLeave);
		area.addEventListener('drop', onDrop);
		// The desktop app's own drops (`lib/dnd/os-file-drop.ts`).
		area.addEventListener(OS_FILE_DROP_EVENT, onNative);
		area.setAttribute('data-os-drop-target', '');
		area.setAttribute('data-os-drop-label', 'Drop to attach');
		return () => {
			area.removeEventListener('dragover', onOver);
			area.removeEventListener('dragleave', onLeave);
			area.removeEventListener('drop', onDrop);
			area.removeEventListener(OS_FILE_DROP_EVENT, onNative);
			area.removeAttribute('data-os-drop-target');
			area.removeAttribute('data-os-drop-label');
			setOver(null);
		};
	}, [inside, enabled]);

	if (!over) return null;
	const { top, left, width, height } = over;
	return (
		<div className="cvw-drop" style={{ top, left, width, height }}>
			Drop to attach
		</div>
	);
}
