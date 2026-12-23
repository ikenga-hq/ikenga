import type { ReactNode } from 'react';

/** A section with nothing in it: what would be here, and the one thing to do. */
export function SectionEmpty({
	title,
	action,
	onAction,
	children,
}: {
	title: string;
	action: string;
	onAction: () => void;
	children: ReactNode;
}) {
	return (
		<div className="flex flex-col items-start gap-1.5 px-3 py-2">
			<h3 className="text-xs font-semibold text-foreground">{title}</h3>
			<p className="text-xs text-muted-foreground">{children}</p>
			<button
				type="button"
				onClick={onAction}
				className="rounded text-xs text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
			>
				{action}
			</button>
		</div>
	);
}

export function SectionNote({ children }: { children: ReactNode }) {
	return (
		<p role="status" className="px-3 py-2 text-xs text-muted-foreground">
			{children}
		</p>
	);
}
