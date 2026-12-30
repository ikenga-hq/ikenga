// .docx preview (WP-07). mammoth converts the document to semantic HTML, which
// is then run through DOMPurify before it touches the DOM: no scripts, no event
// handlers, images only as data: URLs (mammoth inlines them as such). Loaded
// lazily from auto-router so mammoth stays out of the main chunk.

import { useEffect, useState } from 'react';
import DOMPurify from 'dompurify';
import mammoth from 'mammoth';
import { FileProblem } from '../chrome/file-problem';
import { Opening } from '../chrome/opening';
import { type LoadedFile, WithFile } from '../lib/with-file';

interface DocxViewProps {
	path: string;
}

const DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp|bmp|svg\+xml);/i;

let hooked = false;
function ensureHook() {
	if (hooked) return;
	hooked = true;
	DOMPurify.addHook('afterSanitizeAttributes', (node) => {
		if (node.tagName === 'IMG') {
			const src = node.getAttribute('src') ?? '';
			if (!DATA_IMAGE.test(src)) node.remove();
		}
		if (node.tagName === 'A') {
			const href = node.getAttribute('href') ?? '';
			if (href.startsWith('#')) {
				// A place in the document. As a link it would be one in Ikenga's own page.
				node.removeAttribute('href');
				node.setAttribute('data-jump', href.slice(1));
				node.setAttribute('role', 'link');
				node.setAttribute('tabindex', '0');
				return;
			}
			node.setAttribute('rel', 'noopener noreferrer');
			node.setAttribute('target', '_blank');
		}
	});
}

/** Sanitise converter output. Exported for the test. */
export function sanitizeDocxHtml(html: string): string {
	ensureHook();
	return DOMPurify.sanitize(html, {
		USE_PROFILES: { html: true },
		FORBID_TAGS: [
			'style',
			'script',
			'iframe',
			'object',
			'embed',
			'form',
			'link',
			'meta',
			'base',
			'svg',
			'math',
		],
		FORBID_ATTR: ['style'],
		ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|data:image\/|#)/i,
		ADD_DATA_URI_TAGS: ['img'],
	});
}

/** Bytes → sanitised HTML. Exported for the test. */
export async function docxToHtml(bytes: Uint8Array): Promise<string> {
	const buf = bytes.buffer.slice(
		bytes.byteOffset,
		bytes.byteOffset + bytes.byteLength
	) as ArrayBuffer;
	const res = await mammoth.convertToHtml({ arrayBuffer: buf }, { idPrefix: 'word-' });
	return sanitizeDocxHtml(res.value);
}

export function DocxView({ path }: DocxViewProps) {
	return <WithFile path={path}>{(file) => <Converted file={file} />}</WithFile>;
}

function Converted({ file }: { file: LoadedFile }) {
	const [html, setHtml] = useState<string | { why: string } | null>(null);

	useEffect(() => {
		let on = true;
		setHtml(null);
		docxToHtml(file.bytes).then(
			(h) => on && setHtml(h),
			(e) => on && setHtml({ why: e instanceof Error ? e.message : String(e) })
		);
		return () => {
			on = false;
		};
	}, [file]);

	if (html === null) return <Opening path={file.path} />;
	if (typeof html !== 'string') {
		return <FileProblem path={file.path} problem={{ kind: 'broken', detail: html.why }} />;
	}
	/** To the heading, the note or the bookmark a link inside the document names. */
	const jump = (from: EventTarget, page: HTMLElement): boolean => {
		const link = from instanceof Element ? from.closest<HTMLElement>('a[data-jump]') : null;
		if (!link) return false;
		const to = page.querySelector<HTMLElement>(`#${CSS.escape(link.dataset.jump ?? '')}`);
		if (to) {
			to.scrollIntoView({ block: 'start' });
			to.tabIndex = -1;
			to.focus({ preventScroll: true });
		}
		return true;
	};
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: for the links inside
		<div
			className="h-full overflow-auto"
			data-state="docx-ready"
			onClick={(e) => jump(e.target, e.currentTarget)}
			onKeyDown={(e) => {
				if (e.key === 'Enter' && jump(e.target, e.currentTarget)) e.preventDefault();
			}}
		>
			<div
				className="mx-auto w-full max-w-[72ch] px-8 py-8 text-sm leading-relaxed text-foreground [&_a]:cursor-pointer [&_a]:text-primary [&_a]:underline [&_a:not([href]):not([data-jump])]:cursor-auto [&_a:not([href]):not([data-jump])]:text-inherit [&_a:not([href]):not([data-jump])]:no-underline [&_:focus]:outline-none [&_a:focus-visible]:outline [&_a:focus-visible]:outline-1 [&_h1]:mb-3 [&_h1]:mt-6 [&_h1]:text-2xl [&_h1]:font-semibold [&_h2]:mb-2 [&_h2]:mt-5 [&_h2]:text-xl [&_h2]:font-semibold [&_h3]:mb-2 [&_h3]:mt-4 [&_h3]:text-lg [&_h3]:font-semibold [&_img]:my-3 [&_img]:max-w-full [&_ol]:my-3 [&_ol]:list-decimal [&_ol]:pl-6 [&_p]:my-3 [&_table]:my-4 [&_table]:border-collapse [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-border [&_th]:px-2 [&_th]:py-1 [&_ul]:my-3 [&_ul]:list-disc [&_ul]:pl-6"
				// biome-ignore lint/security/noDangerouslySetInnerHtml: sanitised by DOMPurify above
				dangerouslySetInnerHTML={{ __html: html }}
			/>
		</div>
	);
}
