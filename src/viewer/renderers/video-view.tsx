import { useEffect, useState } from 'react';
import { allowFetch, viewerServe, viewerStop, type ViewerHandle } from '@/lib/tauri-cmd';
import { FileProblem } from '../chrome/file-problem';
import { Opening } from '../chrome/opening';
import { type FileProblem as Problem, problemOf, refuseOnlineOnly } from '../lib/file-problem';
import { basename, dirname, encodeUrlPath } from '../lib/path';

const BROKEN: Problem = { kind: 'broken' };

interface VideoViewProps {
	path: string;
}

// Plays via the localhost viewer server so the browser can stream rather than
// loading the whole file into memory like a Blob URL would. Same security
// model as the HTML frame: token-scoped origin, allowlisted root.
export function VideoView(props: VideoViewProps) {
	return <LocalVideoView {...props} />;
}

function LocalVideoView({ path }: VideoViewProps) {
	const [state, setState] = useState<
		| { kind: 'loading' }
		| { kind: 'ready'; src: string; handle: ViewerHandle }
		| { kind: 'error'; message: string }
	>({ kind: 'loading' });
	const [failed, setFailed] = useState(false);
	const [turn, setTurn] = useState(0);
	const again = () => setTurn((n) => n + 1);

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
		<div className="flex h-full w-full items-center justify-center bg-black">
			<video
				src={state.src}
				controls
				onError={() => setFailed(true)}
				className="max-h-full max-w-full"
				// eslint-disable-next-line jsx-a11y/media-has-caption
			/>
		</div>
	);
}
