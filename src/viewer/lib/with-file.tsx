// Reads a file for a viewer that only shows it, and says so while it can't.

import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { allowFetch } from '@/lib/tauri-cmd';
import { FileProblem } from '../chrome/file-problem';
import { Opening } from '../chrome/opening';
import { type FileProblem as Problem, problemOf } from './file-problem';
import { readViewerFile } from './read-file';

export interface LoadedFile {
	path: string;
	bytes: Uint8Array;
	mime: string;
}

export function WithFile({
	path,
	mayBeEmpty,
	children,
}: {
	path: string;
	/** Nothing in it is something this viewer can show. */
	mayBeEmpty?: boolean;
	/** The same `file` until it is read again. */
	children: (file: LoadedFile) => ReactNode;
}) {
	const [state, setState] = useState<{ file: LoadedFile } | { problem: Problem } | null>(null);
	const [turn, setTurn] = useState(0);
	const again = useCallback(() => setTurn((n) => n + 1), []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `turn` reads it again
	useEffect(() => {
		let on = true;
		setState(null);
		readViewerFile(path).then(
			(res) => {
				if (!on) return;
				const bytes = res.bytes instanceof Uint8Array ? res.bytes : new Uint8Array(res.bytes);
				setState(
					bytes.length === 0 && !mayBeEmpty
						? { problem: { kind: 'empty' } }
						: { file: { path, bytes, mime: res.mime } }
				);
			},
			(e) => on && setState({ problem: problemOf(e) })
		);
		return () => {
			on = false;
		};
	}, [path, turn, mayBeEmpty]);

	if (state === null) return <Opening path={path} />;
	if ('file' in state) return <>{children(state.file)}</>;
	const { problem } = state;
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
