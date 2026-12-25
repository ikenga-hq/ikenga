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
import { Password } from '../pdf/ask-first';
import { type GoTo, Reader } from '../pdf/reader';
import type { PdfFile } from '../pdf/use-find';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

/** Nothing in the file is run: no forms of its own kind, no code made from it. */
const OPTIONS = { enableXfa: false, isEvalSupported: false };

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
	const [link, setLink] = useState<string | null>(null);
	const goTo = useRef<GoTo>(undefined);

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
					ref={tameLinks}
					className="h-full"
					file={file}
					options={OPTIONS}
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
					{pdf && (
						<Reader path={path} pdf={pdf} goTo={goTo} link={link} onLink={setLink} />
					)}
				</Document>
			</div>
		</>
	);
}

/** A link only says where it leads; `Reader` asks, and opens it in the browser. */
function tameLinks(doc: DocumentRef | null) {
	const service = doc?.linkService.current;
	if (!service) return;
	service.addLinkAttributes = (a: HTMLAnchorElement, url: string) => {
		if (!/^(https?|mailto):/i.test(url)) return;
		a.dataset.url = url;
		a.title = url;
		a.tabIndex = 0;
		a.setAttribute('role', 'link');
		a.setAttribute('aria-label', url);
	};
}
