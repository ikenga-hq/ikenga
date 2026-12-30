// What is asked for, in full, wherever a request is answered.

import { cn } from '@/components/ui/utils';

const LONG_LINES = 12;
const LONG_CHARS = 900;

/** The whole request. It wraps and is never cut; a long one scrolls, and then
 *  the box is a Tab stop so the keyboard can reach the rest. */
export function RequestText({ text }: { text: string }) {
	const long = text.length > LONG_CHARS || text.split('\n').length > LONG_LINES;
	const box =
		'rounded-[var(--radius-sm)] border border-border bg-[var(--bg-sunken)] px-2.5 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring';
	const words = (
		<pre className="whitespace-pre-wrap font-mono text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]">
			{text}
		</pre>
	);
	if (!long) return <div className={box}>{words}</div>;
	return (
		<section
			// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable by keyboard
			tabIndex={0}
			aria-label="The whole request"
			data-request-scroll=""
			className={cn(box, 'max-h-64 overflow-y-auto')}
		>
			{words}
		</section>
	);
}
