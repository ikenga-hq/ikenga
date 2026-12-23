import { AlertTriangle } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '@/components/ui/utils';
import { personOnly } from '@/lib/person-only';

/** A line under the studio's bar, in the look of the editor's own banners. */
export function StudioNotice({
	state,
	tone = 'warning',
	actions = [],
	children,
}: {
	state: string;
	tone?: 'warning' | 'error';
	actions?: { label: string; run: () => void; disabled?: boolean; personOnly?: boolean }[];
	children: ReactNode;
}) {
	return (
		<div
			role="alert"
			data-state={state}
			className={cn(
				'flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-1.5 text-[13px] text-foreground',
				tone === 'error'
					? 'border-[var(--danger-mark)] bg-[var(--danger-wash)]'
					: 'border-[var(--achievement-mark)] bg-[var(--achievement-wash)]'
			)}
		>
			<AlertTriangle aria-hidden className="h-3.5 w-3.5 shrink-0" />
			<span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
			{actions.map((a) => (
				<button
					key={a.label}
					type="button"
					{...(a.personOnly ? personOnly : {})}
					onClick={a.run}
					disabled={a.disabled}
					className="rounded px-1.5 py-0.5 font-medium underline-offset-2 hover:underline disabled:opacity-50"
				>
					{a.label}
				</button>
			))}
		</div>
	);
}
