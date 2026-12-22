// What the engine wrote, as Markdown. It is untrusted (docs/chat/spec.md §10):
// no raw HTML, no web image until asked for, and links that say where they go.

import { ImageOff } from 'lucide-react';
import { type ComponentProps, memo, type ReactNode, useMemo } from 'react';

import { Markdown } from '@/components/markdown';
import { useKept } from './timeline-context';

/** Everything someone could write as a link's text, to compare with its host. */
function textOf(node: ReactNode): string {
	if (typeof node === 'string' || typeof node === 'number') return String(node);
	if (Array.isArray(node)) return node.map(textOf).join('');
	if (node && typeof node === 'object' && 'props' in node) {
		return textOf((node.props as { children?: ReactNode }).children);
	}
	return '';
}

function webUrl(href: string): URL | null {
	try {
		const url = new URL(href);
		return /^(https?|mailto):$/.test(url.protocol) ? url : null;
	} catch {
		return null;
	}
}

function Link({ href = '', children }: ComponentProps<'a'>) {
	const url = webUrl(href);
	// A path, or an address nothing here can open: only its words.
	if (!url) return <span>{children}</span>;
	const where = url.protocol === 'mailto:' ? url.pathname : url.host;
	const said = textOf(children).trim();
	// Only when the words are the address itself is the host already said.
	const plain = said === href || said === url.href || said === where;
	return (
		<>
			<a href={url.href} target="_blank" rel="noopener noreferrer" title={url.href}>
				{children}
			</a>
			{!plain && <span className="tl-host"> ({where})</span>}
		</>
	);
}

function WebImage({ src, alt }: ComponentProps<'img'>) {
	const address = typeof src === 'string' ? src : '';
	const url = webUrl(address);
	const [shown, show] = useKept(`img:${address}`, false);
	if (!url || url.protocol === 'mailto:') {
		return <span className="tl-host">[picture: {alt || address || 'no description'}]</span>;
	}
	if (shown) {
		return (
			<span className="tl-webimg">
				<img src={url.href} alt={alt ?? ''} referrerPolicy="no-referrer" />
				<span className="tl-cap">{url.host}</span>
			</span>
		);
	}
	// Spans: a picture in Markdown sits inside a paragraph.
	return (
		<span className="tl-web tl-file">
			<ImageOff size={16} aria-hidden />
			<span>
				<b>Image from {url.host}</b>
				{alt && <small>{alt}</small>}
				<small>Not loaded. Loading it tells that site you opened this conversation.</small>
			</span>
			<button type="button" className="tl-btn" onClick={() => show(true)}>
				Load image
			</button>
		</span>
	);
}

const OVERRIDES = { a: Link, img: WebImage };

/**
 * Cut Markdown where a blank line ends a block, so text that is still
 * arriving re-reads its last block and not all of it. Never inside a code
 * fence or a list, and not at all when links are defined apart from their use.
 */
export function blocksOf(text: string): string[] {
	if (/^ {0,3}\[[^\]]+\]:/m.test(text)) return [text];
	const blocks: string[] = [];
	let block: string[] = [];
	let fence: string | null = null;
	let list = false;
	let blank = false;
	for (const line of text.split('\n')) {
		const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
		const item = /^\s*([-*+]|\d+[.)])\s/.test(line);
		if (fence === null && blank && line.trim() && !(list && (item || /^\s/.test(line)))) {
			blocks.push(block.join('\n'));
			block = [];
			list = false;
		}
		if (mark && fence === null) fence = mark;
		else if (mark && fence && mark[0] === fence[0] && mark.length >= fence.length) {
			if (/^\s*[`~]+\s*$/.test(line)) fence = null;
		}
		if (fence === null && item) list = true;
		blank = fence === null && !line.trim();
		block.push(line);
	}
	if (block.some((l) => l.trim())) blocks.push(block.join('\n'));
	return blocks;
}

const Block = memo(function Block({ text }: { text: string }) {
	return <Markdown content={text} density="compact" linkPaths={false} overrides={OVERRIDES} />;
});

/** A paragraph at a time, for someone who asked for less movement. */
const calm = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

export const ReplyText = memo(function ReplyText({
	text,
	streaming = false,
}: {
	text: string;
	streaming?: boolean;
}) {
	const blocks = useMemo(() => {
		if (!streaming) return blocksOf(text);
		const all = blocksOf(text);
		return calm() && !/\n\s*\n\s*$/.test(text) ? all.slice(0, -1) : all;
	}, [text, streaming]);
	return (
		<div className={streaming ? 'tl-md tl-caret' : 'tl-md'}>
			{blocks.map((b, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: text only grows at its end.
				<Block key={i} text={b} />
			))}
		</div>
	);
});
