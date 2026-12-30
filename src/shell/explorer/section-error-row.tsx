import { AlertCircle, Info } from 'lucide-react';
import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';

// A compact "couldn't load" row for explorer sections. A failed read is not
// an empty list, so sections render this instead of their empty state (or
// above a partial list) — with the reason and a retry when there is one.

export function SectionErrorRow({
	message,
	detail,
	reason,
	onRetry,
	actionLabel = 'Retry',
	tone = 'error',
}: {
	message: string;
	detail?: string;
	/** What the computer said, on hover: not for everyone. */
	reason?: string;
	onRetry?: () => void;
	/** Label for the `onRetry` button (e.g. "Dismiss" for a notice). */
	actionLabel?: string;
	/** `info` is for a notice that isn't a failure (e.g. "saving resumed"). */
	tone?: 'error' | 'info';
}) {
	const Icon = tone === 'info' ? Info : AlertCircle;
	return (
		<div
			role={tone === 'info' ? 'status' : 'alert'}
			data-testid="explorer-section-error"
			data-tone={tone}
			className="flex items-start gap-2 px-2.5 py-2 text-[13px]"
			title={reason}
		>
			<Icon
				aria-hidden
				className={cn(
					'mt-0.5 h-3.5 w-3.5 shrink-0',
					tone === 'info' ? 'text-muted-foreground' : 'text-[var(--danger-mark)]'
				)}
			/>
			<div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
				<div className="min-w-0 [overflow-wrap:anywhere]">
					<p className="m-0 font-medium text-foreground">{message}</p>
					{detail && <p className="m-0 text-xs text-muted-foreground">{detail}</p>}
				</div>
				{onRetry && (
					<PanelButton kind="outline" onClick={onRetry}>
						{actionLabel}
					</PanelButton>
				)}
			</div>
		</div>
	);
}

export function errorMessageOf(err: unknown): string {
	if (err instanceof Error) return err.message;
	return typeof err === 'string' ? err : String(err);
}
