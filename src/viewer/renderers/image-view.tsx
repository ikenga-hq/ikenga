import { useEffect, useState } from 'react';
import { RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { FileProblem } from '../chrome/file-problem';
import { basename } from '../lib/path';
import { type LoadedFile, WithFile } from '../lib/with-file';

interface ImageViewProps {
	path: string;
}

export function ImageView({ path }: ImageViewProps) {
	return <WithFile path={path}>{(file) => <Picture file={file} />}</WithFile>;
}

function Picture({ file }: { file: LoadedFile }) {
	const [url, setUrl] = useState<string | null>(null);
	const [scale, setScale] = useState(1);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		const made = URL.createObjectURL(
			new Blob([file.bytes as Uint8Array<ArrayBuffer>], { type: file.mime || 'image/*' })
		);
		setUrl(made);
		setScale(1);
		setFailed(false);
		return () => URL.revokeObjectURL(made);
	}, [file]);

	if (failed) return <FileProblem path={file.path} problem={{ kind: 'broken' }} />;
	if (!url) return null;

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/20 px-3 py-1.5 text-xs">
				<Button
					variant="ghost"
					size="sm"
					className="h-7 w-7 p-0"
					aria-label="Zoom out"
					onClick={() => setScale((s) => Math.max(0.1, s - 0.25))}
				>
					<ZoomOut className="h-3.5 w-3.5" />
				</Button>
				<span className="tabular-nums text-muted-foreground">{Math.round(scale * 100)}%</span>
				<Button
					variant="ghost"
					size="sm"
					className="h-7 w-7 p-0"
					aria-label="Zoom in"
					onClick={() => setScale((s) => Math.min(8, s + 0.25))}
				>
					<ZoomIn className="h-3.5 w-3.5" />
				</Button>
				<Button
					variant="ghost"
					size="sm"
					className="h-7 w-7 p-0"
					onClick={() => setScale(1)}
					aria-label="Reset zoom"
					title="Reset zoom"
				>
					<RotateCcw className="h-3.5 w-3.5" />
				</Button>
				<span className="ml-auto font-mono text-[10px] text-muted-foreground">{file.mime}</span>
			</div>
			<div className="flex-1 overflow-auto bg-[radial-gradient(circle,_var(--muted)_1px,_transparent_1px)] [background-size:16px_16px]">
				<div className="flex min-h-full min-w-full items-center justify-center p-6">
					<img
						src={url}
						alt={basename(file.path)}
						onError={() => setFailed(true)}
						style={{ transform: `scale(${scale})`, transformOrigin: 'center' }}
						className="max-w-none transition-transform duration-100"
					/>
				</div>
			</div>
		</div>
	);
}
