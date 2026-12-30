// A name in a narrow list. A long one is cut in the middle, so that its ending
// stays: `round.ts` and `round.test.ts` must not look the same. The whole name is
// what a screen reader gets, and what shows while its row has the keyboard focus.

import { cn } from '@/components/ui/utils';

/** Shorter ones fit any width the sidebar can have. */
const FITS = 16;

/** Where to cut: before the last three letters of the name and its endings. */
export function endingAt(name: string): number {
	const ending = /.{0,3}(?:\.[^.\s]{1,8}){1,2}$/.exec(name)?.[0] ?? name.slice(-6);
	return name.length - ending.length;
}

export function FileName({ name, className }: { name: string; className?: string }) {
	if (name.length <= FITS) return <span className={cn('min-w-0 truncate', className)}>{name}</span>;
	const at = endingAt(name);
	return (
		<span className={cn('min-w-0', className)}>
			<span className="sr-only [overflow-wrap:anywhere] group-focus-visible/row:not-sr-only group-data-[by-key]/row:not-sr-only">
				{name}
			</span>
			<span aria-hidden className="flex min-w-0 whitespace-pre group-focus-visible/row:hidden group-data-[by-key]/row:hidden">
				<span className="truncate">{name.slice(0, at)}</span>
				<span className="shrink-0">{name.slice(at)}</span>
			</span>
		</span>
	);
}
