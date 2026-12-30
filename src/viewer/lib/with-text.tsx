// A text file for a viewer that only shows it.

import { type ReactNode, useState } from 'react';
import { FileProblem } from '../chrome/file-problem';
import { decodeForView, looksBinary } from '../editing/text-document';
import { type LoadedFile, WithFile } from './with-file';

export function WithText({ path, children }: { path: string; children: (text: string) => ReactNode }) {
	return (
		<WithFile path={path}>{(file) => <Decoded file={file}>{children}</Decoded>}</WithFile>
	);
}

function Decoded({ file, children }: { file: LoadedFile; children: (text: string) => ReactNode }) {
	// Once, as long as it is the same reading: a new string is a new render of it all.
	const [text] = useState(() => (looksBinary(file.bytes) ? null : decodeForView(file.bytes)));
	const [anyway, setAnyway] = useState(false);
	if (text !== null) return <>{children(text)}</>;
	if (anyway) return <>{children(decodeForView(file.bytes))}</>;
	return (
		<FileProblem path={file.path} problem={{ kind: 'not-text' }} onOpen={() => setAnyway(true)} />
	);
}
