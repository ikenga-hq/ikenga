import { useMemo } from 'react';
import { plural } from '@/lib/work-lists/words';
import type { Difference } from './page-differences';
import { differencesOf } from './page-differences';

const cut = (s: string) => (s.length > 160 ? `${s.slice(0, 160)}…` : s);

function words(d: Difference, left: string, right: string): string {
	switch (d.kind) {
		case 'changed':
			return `“${cut(d.left ?? '')}” is “${cut(d.right ?? '')}” in ${right}`;
		case 'left':
			return `“${cut(d.left ?? '')}” is only in ${left}`;
		case 'right':
			return `“${cut(d.right ?? '')}” is only in ${right}`;
		case 'moved':
			return `“${cut(d.right ?? '')}” is in another place`;
	}
}

const MOST = 200;

export function DifferenceList({
	left,
	right,
	leftName,
	rightName,
}: {
	left: string;
	right: string;
	leftName: string;
	rightName: string;
}) {
	const { texts, tooDifferent, also } = useMemo(() => differencesOf(left, right), [left, right]);
	return (
		<section aria-label="What’s different" className="flex min-h-0 flex-col gap-2">
			<div className="flex items-baseline justify-between gap-2">
				<h2 className="text-sm font-semibold text-foreground">What’s different</h2>
				<span className="text-xs text-muted-foreground">
					{texts.length > 0 && plural(texts.length, 'text')}
				</span>
			</div>
			<div className="min-h-0 overflow-y-auto rounded-[var(--radius-lg)] border border-border bg-[var(--bg-surface)] text-[13px]">
				{tooDifferent && (
					<p className="px-4 py-3 text-muted-foreground">
						The two are too different to list each text. {leftName} has{' '}
						{plural(tooDifferent.left, 'text')}, {rightName} has{' '}
						{plural(tooDifferent.right, 'text')}.
					</p>
				)}
				{!tooDifferent && texts.length === 0 && also.length === 0 && (
					<p className="px-4 py-3 text-muted-foreground">Nothing. The two files are the same.</p>
				)}
				{texts.length > 0 && (
					<ul className="divide-y divide-border-soft">
						{texts.slice(0, MOST).map((d, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: the list is made whole each time
							<li key={i} className="flex flex-wrap gap-x-4 gap-y-0.5 px-4 py-2">
								<span className="w-44 shrink-0 font-medium text-foreground">{d.part}</span>
								<span className="min-w-0 flex-1 basis-64 text-muted-foreground [overflow-wrap:anywhere]">
									{words(d, leftName, rightName)}
									{d.under && <span className="block text-xs">Under “{cut(d.under)}”</span>}
								</span>
							</li>
						))}
					</ul>
				)}
				{texts.length > MOST && (
					<p className="border-t border-border-soft px-4 py-2 text-muted-foreground">
						And {texts.length - MOST} more.
					</p>
				)}
				{also.length > 0 && (
					<p className="border-t border-border-soft px-4 py-2 text-muted-foreground first:border-t-0">
						{!tooDifferent && texts.length === 0 && 'The texts are the same. '}
						Also different: {also.join(', ').toLowerCase()}.
					</p>
				)}
			</div>
			<p className="text-xs text-muted-foreground">
				From the two files. What a script draws on the page isn’t compared.
			</p>
		</section>
	);
}
