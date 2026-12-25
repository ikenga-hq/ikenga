// A Markdown document as it reads, with a word about the pictures it wants from the
// internet: fetching one tells its host that, and when, the file was opened. Badges in
// a README are such pictures.

import { useEffect, useRef, useState } from 'react';
import { Markdown } from '@/components/markdown';
import { SmallButton } from '@/shell/changes/bits';
import { personOnly } from '@/lib/person-only';
import { hasImageRefs } from '../lib/markdown-assets';
import { dirname } from '../lib/path';
import { useDocAssetResolver } from '../lib/use-doc-asset-base';

/** `false`: they are loaded without a word. */
const ASK_FIRST = true;

/** Files whose pictures were asked for, as long as the app runs. */
const wanted = new Set<string>();

export function MarkdownBody({
	path,
	text,
	sourceLines,
}: {
	path: string;
	text: string;
	sourceLines?: boolean;
}) {
	const [asked, setAsked] = useState<string | null>(null);
	const outside = !ASK_FIRST || wanted.has(path) || asked === path;
	const resolveImageSrc = useDocAssetResolver(path, hasImageRefs(text), outside);
	const box = useRef<HTMLDivElement>(null);
	const [left, setLeft] = useState('');

	// Counted where they were left out, so what is said is what is seen.
	// biome-ignore lint/correctness/useExhaustiveDependencies: after each new text or choice
	useEffect(() => {
		const out = box.current?.querySelectorAll<HTMLElement>('[data-picture-from]') ?? [];
		setLeft(leftOut([...out].map((e) => e.dataset.pictureFrom ?? '')));
	}, [text, resolveImageSrc]);

	return (
		<div ref={box} className="mx-auto w-full max-w-[72ch] px-8 py-8">
			{left && (
				<div
					role="status"
					className="mb-6 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[var(--radius-md)] border border-border bg-[var(--bg-surface)] px-3 py-2 text-[13px] text-muted-foreground"
				>
					<span className="min-w-0 flex-1 basis-60 [overflow-wrap:anywhere]">{left}</span>
					<SmallButton
						{...personOnly}
						onClick={() => {
							wanted.add(path);
							setAsked(path);
						}}
					>
						Show pictures
					</SmallButton>
				</div>
			)}
			<Markdown
				content={text}
				cwd={dirname(path)}
				allowHtml
				sourceLines={sourceLines}
				resolveImageSrc={resolveImageSrc}
			/>
		</div>
	);
}

/** "3 pictures from img.shields.io and 1 other place aren’t shown." */
export function leftOut(from: string[]): string {
	if (from.length === 0) return '';
	const hosts = [...new Set(from)];
	const others = hosts.length - 1;
	const where = others === 0 ? hosts[0] : `${hosts[0]} and ${others} other place${others === 1 ? '' : 's'}`;
	return from.length === 1
		? `1 picture from ${where} isn’t shown. Loading it tells that place you opened this.`
		: `${from.length} pictures from ${where} aren’t shown. Loading them tells ${others === 0 ? 'that place' : 'those places'} you opened this.`;
}
