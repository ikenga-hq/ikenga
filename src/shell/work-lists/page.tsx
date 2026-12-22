// The page every work list is drawn on: a heading, the list, and the thing you
// picked beside it. In a narrow pane the picked thing takes the list's place.

import { ArrowLeft } from 'lucide-react';
import { type KeyboardEvent, type ReactNode, useEffect, useRef } from 'react';
import { cn } from '@/components/ui/utils';
import { PanelButton } from '@/shell/notifications/needs-you-row';

export const FIELD =
	'w-full rounded-[var(--radius-md)] border border-[var(--edge)] bg-[var(--bg-sunken)] px-3 text-[13px] text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60';

/** Up and Down move between rows. */
function moveInList(e: KeyboardEvent<HTMLElement>) {
	const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
	const at = (e.target as HTMLElement).closest<HTMLElement>('[data-row-open]');
	if (!step || !at) return;
	const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-row-open]')];
	const next = rows[rows.indexOf(at) + step];
	if (!next) return;
	e.preventDefault();
	next.focus();
}

export function ListPage({
	testId,
	title,
	lede,
	actions,
	children,
	detail,
	detailKey,
	onCloseDetail,
}: {
	testId: string;
	title: string;
	lede: string;
	actions?: ReactNode;
	children: ReactNode;
	/** The picked row, or `null`. */
	detail: ReactNode | null;
	/** Which one it is: focus moves into it when this changes. */
	detailKey: string | null;
	onCloseDetail: () => void;
}) {
	const panel = useRef<HTMLElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const shown = useRef(detailKey);
	useEffect(() => {
		const before = shown.current;
		shown.current = detailKey;
		if (detailKey === before) return;
		if (detailKey) panel.current?.focus();
		else if (before && document.activeElement === document.body) {
			// It closed: back to the row it came from.
			[...(list.current?.querySelectorAll<HTMLElement>('[data-row-open]') ?? [])]
				.find((el) => el.dataset.rowOpen === before)
				?.focus();
		}
	}, [detailKey]);

	return (
		<div data-testid={testId} className="@container/list h-full bg-background">
			<div className="flex h-full min-h-0">
				{/* biome-ignore lint/a11y/noStaticElementInteractions: arrow keys bubble up from the rows */}
				<div
					ref={list}
					onKeyDown={moveInList}
					className={cn(
						'min-w-0 flex-1 overflow-y-auto overflow-x-hidden',
						detail && 'hidden @min-[54rem]/list:block'
					)}
				>
					<div className="mx-auto flex w-full max-w-[960px] flex-col gap-6 px-5 py-7 @min-[44rem]/list:px-10">
						<header className="flex flex-wrap items-start justify-between gap-3">
							<div className="flex min-w-0 flex-col gap-1.5">
								<h1 className="text-[28px] font-medium leading-[1.15] text-foreground [font-family:var(--font-display)]">
									{title}
								</h1>
								<p className="text-[13px] text-muted-foreground">{lede}</p>
							</div>
							{actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
						</header>
						{children}
					</div>
				</div>
				{detail && (
					<aside
						ref={panel}
						tabIndex={-1}
						aria-label="Details"
						onKeyDown={(e) => {
							if (e.key !== 'Escape' || e.defaultPrevented) return;
							e.preventDefault();
							onCloseDetail();
						}}
						className="flex w-full min-w-0 flex-col gap-4 overflow-y-auto overflow-x-hidden bg-[var(--bg-surface)] p-5 outline-none @min-[54rem]/list:w-80 @min-[54rem]/list:shrink-0 @min-[54rem]/list:border-l @min-[54rem]/list:border-border"
					>
						<div className="@min-[54rem]/list:hidden">
							<PanelButton kind="quiet" onClick={onCloseDetail}>
								<ArrowLeft aria-hidden className="mr-1.5 h-4 w-4" />
								Back to the list
							</PanelButton>
						</div>
						{detail}
					</aside>
				)}
			</div>
		</div>
	);
}

/** "When: Every night". */
export function Facts({ rows }: { rows: readonly (readonly [string, ReactNode] | null)[] }) {
	return (
		<dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[13px]">
			{rows.map(
				(r) =>
					r && (
						<div key={r[0]} className="contents">
							<dt className="text-muted-foreground">{r[0]}</dt>
							<dd className="text-right text-foreground [overflow-wrap:anywhere]">{r[1]}</dd>
						</div>
					)
			)}
		</dl>
	);
}
