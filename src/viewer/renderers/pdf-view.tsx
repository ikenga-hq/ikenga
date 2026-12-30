import { useMemo, useRef, useState } from 'react';
import { Document, pdfjs } from 'react-pdf';
// pdfjs-dist v5 has empty `exports`, so we can't import the worker as a
// bare-spec subpath. Copy is committed at public/pdf.worker.min.mjs and
// served by Vite at the root.
const workerUrl = '/pdf.worker.min.mjs';
import 'react-pdf/dist/Page/AnnotationLayer.css';
import 'react-pdf/dist/Page/TextLayer.css';
import '../pdf/pdf.css';
import { FileProblem } from '../chrome/file-problem';
import { Opening } from '../chrome/opening';
import type { FileProblem as Problem } from '../lib/file-problem';
import { type LoadedFile, WithFile } from '../lib/with-file';
import { addLinkAttributes } from '../pdf/link-out';
import { Password } from '../pdf/password';
import { type GoTo, Reader } from '../pdf/reader';
import type { PdfFile } from '../pdf/use-find';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

/** Nothing in the file is run: no forms of its own kind, no code made from it. */
const OPTIONS = {
	enableXfa: false,
	isEvalSupported: false,
	// `openjpeg.wasm`, for scans in JPEG 2000. From the same version as the worker.
	wasmUrl: '/pdf/',
};

/** The tables for Chinese, Japanese and Korean text that brings no font aren't part of
 *  Ikenga (1.7 MB). pdf.js asks for one here, and then guesses. */
function optionsTelling(onGuess: () => void) {
	return {
		...OPTIONS,
		CMapReaderFactory: class {
			async fetch({ name }: { name: string }) {
				onGuess();
				throw new Error(`no character map ${name}`);
			}
		},
	};
}

interface PdfViewProps {
	path: string;
}

export function PdfView({ path }: PdfViewProps) {
	return <WithFile path={path}>{(file) => <Pdf key={path} loaded={file} />}</WithFile>;
}

type DocumentRef = React.ComponentRef<typeof Document>;

function Pdf({ loaded }: { loaded: LoadedFile }) {
	const { path } = loaded;
	const [pdf, setPdf] = useState<PdfFile | null>(null);
	const [problem, setProblem] = useState<Problem | null>(null);
	const [ask, setAsk] = useState<{ wrong: boolean; say: (password: string) => void } | null>(null);
	const goTo = useRef<GoTo>(undefined);
	const [guessed, setGuessed] = useState(false);
	const options = useMemo(() => optionsTelling(() => setGuessed(true)), []);

	// react-pdf needs a stable reference for `file`, and pdf.js transfers what it is
	// given to its worker: it gets a copy, or a second start would find it empty.
	const file = useMemo(() => ({ data: loaded.bytes.slice() }), [loaded]);

	if (problem) return <FileProblem path={path} problem={problem} />;

	return (
		<>
			{ask && (
				<Password
					path={path}
					wrong={ask.wrong}
					onSay={(password) => {
						setAsk(null);
						ask.say(password);
					}}
				/>
			)}
			<div className={ask ? 'hidden' : 'h-full'}>
				<Document
					ref={ownLinks}
					className="h-full"
					file={file}
					options={options}
					onLoadSuccess={(p) => setPdf(p as PdfFile)}
					onLoadError={(e) => setProblem({ kind: 'broken', detail: e.message })}
					// Its own question is the browser's, which the app's window hasn't got.
					onPassword={(say, reason) =>
						setAsk({ wrong: reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD, say })
					}
					onItemClick={(to) => goTo.current?.(to)}
					loading={<Opening path={path} />}
					error={null}
				>
					{pdf && <Reader path={path} pdf={pdf} goTo={goTo} guessed={guessed} />}
				</Document>
			</div>
		</>
	);
}

function ownLinks(doc: DocumentRef | null) {
	if (doc?.linkService.current) doc.linkService.current.addLinkAttributes = addLinkAttributes;
}
