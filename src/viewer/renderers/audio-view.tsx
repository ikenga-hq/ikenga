import { useEffect, useRef, useState } from 'react';
import { Music } from 'lucide-react';
import { allowFetch, viewerServe, viewerStop, type ViewerHandle } from '@/lib/tauri-cmd';
import { FileProblem } from '../chrome/file-problem';
import { Opening } from '../chrome/opening';
import { type FileProblem as Problem, problemOf, refuseOnlineOnly } from '../lib/file-problem';
import { basename, dirname, encodeUrlPath } from '../lib/path';

const BROKEN: Problem = { kind: 'broken' };

interface AudioViewProps {
	path: string;
}

// Native <audio> renderer for the artifact viewer. The waveform overlay
// (peaks.js) was dropped during the strip-down — the dep weight wasn't
// worth it for a feature that already had to gracefully degrade when
// WebAudio rejected the codec. Reachable from the file viewer the
// moment a user opens an audio file from Files mode.
export function AudioView(props: AudioViewProps) {
	return <LocalAudioView {...props} />;
}

function LocalAudioView({ path }: AudioViewProps) {
	const [state, setState] = useState<
		| { kind: 'loading' }
		| { kind: 'ready'; src: string; handle: ViewerHandle }
		| { kind: 'error'; message: string }
	>({ kind: 'loading' });
	const [failed, setFailed] = useState(false);
	const [turn, setTurn] = useState(0);
	const again = () => setTurn((n) => n + 1);
	const audioRef = useRef<HTMLAudioElement>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `turn` opens it again
	useEffect(() => {
		let cancelled = false;
		let handle: ViewerHandle | null = null;
		setState({ kind: 'loading' });
		setFailed(false);

		// The page's player reads the file itself, so it is asked about first.
		refuseOnlineOnly(path)
			.then(() => viewerServe(dirname(path), path))
			.then((h) => {
				handle = h;
				if (cancelled) {
					void viewerStop(h.token);
					return;
				}
				setState({
					kind: 'ready',
					src: `${h.url}${encodeUrlPath(basename(path))}`,
					handle: h,
				});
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
			if (handle) void viewerStop(handle.token);
		};
	}, [path, turn]);

	if (state.kind === 'loading') return <Opening path={path} />;
	if (state.kind === 'error' || failed) {
		const problem = state.kind === 'error' ? problemOf(state.message) : BROKEN;
		return (
			<FileProblem
				path={path}
				problem={problem}
				onRetry={again}
				onOpen={
					problem.kind === 'online-only'
						? () => {
								allowFetch(path);
								again();
							}
						: undefined
				}
			/>
		);
	}

	return (
		<div className="flex h-full flex-col bg-background">
			<div className="flex flex-1 items-center justify-center text-muted-foreground">
				<Music className="mr-2 h-8 w-8 opacity-40" />
				<span className="text-sm">{basename(path)}</span>
			</div>
			<div className="shrink-0 border-t border-border bg-muted/30 p-3">
				<audio
					ref={audioRef}
					src={state.src}
					controls
					onError={() => setFailed(true)}
					className="w-full"
					// eslint-disable-next-line jsx-a11y/media-has-caption
				/>
			</div>
		</div>
	);
}
