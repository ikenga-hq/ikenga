// "Running, not open here": what goes on without a tab. Closing a tab leaves an
// agent or a command running, so there has to be a place that says so.

import { SquareTerminal } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { EngineLogo } from '@/conversation/engine-logo';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { byAPerson } from '@/lib/by-a-person';
import { usePaneStore } from '@/lib/panes/pane-store';
import { useDetachedSurfaces } from '@/lib/window/detached-surfaces';
import { useCompanionStore } from '@/shell/companion/companion-store';
import { showSeatNotice } from '@/shell/companion/seat-notice';
import { terminalEngine, useSeatRoster } from '@/shell/companion/seat-roster';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { endTerminal, shownIds } from '@/terminal/closing';
import { type TerminalTab, useTerminalStore } from '@/terminal/session-store';
import { useTerminalDescriptors, useTerminalTitles } from '@/terminal/use-terminal-titles';

/** "@lead" for one with a seat, else what it runs and where. */
export function useTerminalName(): (id: string) => string {
	const { seats } = useSeatRoster();
	const title = useTerminalTitles();
	return (id) => {
		const seat = seats.find((s) => s.session?.kind === 'terminal' && s.session.terminal_id === id);
		return seat ? `@${seat.name.replace(/^@/, '')}` : (title(id)?.label ?? 'A terminal');
	};
}

/** Running terminals that no tab, the Companion or another window shows. */
export function useUnseenTerminals(): TerminalTab[] {
	const tabs = useTerminalStore((s) => s.tabs);
	const root = usePaneStore((s) => s.root);
	const parked = useCompanionStore((s) => s.tabs);
	const detached = useDetachedSurfaces((s) => s.surfaceToWindow);
	const descriptors = useTerminalDescriptors(tabs.length > 0);
	return useMemo(() => {
		const shown = shownIds({ root, parked, detached }, tabs);
		return tabs.filter((t) => {
			if (t.status !== 'running' || shown.has(t.id)) return false;
			const d = t.ptyId ? descriptors.byPtyId.get(t.ptyId) : undefined;
			return d?.status !== 'exited';
		});
	}, [tabs, root, parked, detached, descriptors]);
}

/** Show a terminal in the focused pane again. */
export function openUnseen(id: string): void {
	useTerminalStore.getState().setClosed(id, false);
	const { focusedId, addTab } = usePaneStore.getState();
	addTab(focusedId, { kind: 'terminal', sessionId: id });
}

export function TerminalGlyph({ tab }: { tab: TerminalTab }): ReactNode {
	const engine = terminalEngine(tab);
	return engine ? (
		<EngineLogo engine={engine} />
	) : (
		<SquareTerminal aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
	);
}

/** The status bar's word for them, and the list behind it. */
export function UnseenTerminals({
	unseen,
	className,
	tabIndex,
}: {
	unseen: TerminalTab[];
	className?: string;
	tabIndex?: number;
}) {
	const nameOf = useTerminalName();
	const [open, setOpen] = useState(false);
	if (unseen.length === 0) return null;
	const end = (id: string) => {
		const name = nameOf(id);
		endTerminal(id).catch((e: unknown) =>
			showSeatNotice(`Couldn’t end ${name}: ${e instanceof Error ? e.message : String(e)}`, {
				variant: 'error',
			})
		);
	};
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger className={className} data-seg="unseen" tabIndex={tabIndex}>
				{unseen.length} running, not open
			</PopoverTrigger>
			<PopoverContent
				align="start"
				side="top"
				aria-label="Running, not open here"
				className="w-[360px] max-w-[calc(100vw-16px)] rounded-[var(--radius-lg)] border-[var(--edge)] bg-[var(--bg-surface)] p-0"
			>
				<h2 className="border-b border-border px-4 py-2.5 text-[13px] font-semibold text-foreground">
					Running, not open here
				</h2>
				<ul className="max-h-[50vh] overflow-y-auto py-1">
					{unseen.map((t) => (
						<li key={t.id} className="flex items-center gap-2 px-4 py-1.5 text-[13px]">
							<TerminalGlyph tab={t} />
							<span className="min-w-0 flex-1 truncate text-foreground" title={t.spec.cwd}>
								{nameOf(t.id)}
							</span>
							<PanelButton
								kind="outline"
								aria-label={`Open ${nameOf(t.id)}`}
								onClick={() => {
									setOpen(false);
									openUnseen(t.id);
								}}
							>
								Open
							</PanelButton>
							{!t.spec.conversationId && (
								<PanelButton
									kind="quiet"
									aria-label={`End ${nameOf(t.id)}`}
									onClick={(e) => byAPerson(e) && end(t.id)}
								>
									End it
								</PanelButton>
							)}
						</li>
					))}
				</ul>
			</PopoverContent>
		</Popover>
	);
}
