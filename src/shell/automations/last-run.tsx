// What the last run printed. Only the last one is kept, and only for commands:
// an agent's run leaves no text here.

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import { agentOpsTailRun } from '@/lib/tauri-cmd';
import { honestRpcError } from '@/lib/transport/unavailable';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import type { AutomationRow } from './types';

/** A log is read in pieces of 256 KB; this is the most kept, from its end. */
const KEEP_CHARS = 512 * 1024;
const MAX_PIECES = 200;

export interface LastRun {
	text: string;
	/** The start was left out: the log is longer than what is kept. */
	cut: boolean;
	mode: 'agent' | 'script' | null;
	running: boolean;
}

export async function readLastRun(jobId: string): Promise<LastRun> {
	let text = '';
	let cut = false;
	let offset = 0;
	for (let i = 0; ; i++) {
		const piece = await agentOpsTailRun(jobId, offset);
		if (!piece.ok) throw new Error(piece.error);
		text += piece.chunk;
		if (text.length > KEEP_CHARS) {
			text = text.slice(-KEEP_CHARS);
			cut = true;
		}
		if (piece.eof || piece.nextOffset <= offset || i >= MAX_PIECES) {
			return { text, cut, mode: piece.mode, running: piece.running };
		}
		offset = piece.nextOffset;
	}
}

const LINES = 6;
const PRE =
	'overflow-auto whitespace-pre-wrap rounded-[var(--radius-sm)] border border-border bg-[var(--bg-sunken)] px-3 py-2 font-mono text-xs leading-relaxed text-foreground outline-none [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring';

export function LastRunSection({ row }: { row: AutomationRow }) {
	const [open, setOpen] = useState(false);
	const jobId = row.job?.id ?? null;
	const query = useQuery({
		queryKey: ['automations', 'last-run', jobId, row.lastRunAtMs] as const,
		queryFn: () => readLastRun(jobId as string),
		enabled: jobId !== null,
		retry: false,
		refetchInterval: (q) => (q.state.data?.running ? 5_000 : false),
	});
	if (!jobId) return null;
	const log = query.data;
	const lines = log?.text.trimEnd().split('\n') ?? [];
	return (
		<section className="flex flex-col gap-1.5">
			<h3 className="text-sm font-semibold text-foreground">
				{log?.running ? 'What this run says' : 'What the last run said'}
			</h3>
			{query.isPending ? (
				<p role="status" className="text-[13px] text-muted-foreground">
					Reading…
				</p>
			) : query.isError ? (
				<div role="alert" className="flex flex-col items-start gap-1 text-[13px]">
					<p className="text-foreground">Couldn’t read it. {honestRpcError(query.error)}</p>
					<PanelButton kind="outline" onClick={() => void query.refetch()}>
						Try again
					</PanelButton>
				</div>
			) : !log?.text.trim() ? (
				<p className="text-[13px] text-muted-foreground">
					{log?.mode === 'agent' || row.job?.mode === 'agent'
						? 'An agent’s run keeps no text here.'
						: 'It printed nothing, or hasn’t run yet.'}
				</p>
			) : (
				<>
					<pre className={PRE}>{lines.slice(-LINES).join('\n')}</pre>
					<p className="text-xs text-muted-foreground">Only the last run is kept.</p>
					<div>
						<PanelButton kind="outline" onClick={() => setOpen(true)}>
							Open log
						</PanelButton>
					</div>
					<Dialog open={open} onOpenChange={setOpen}>
						<DialogContent className="flex max-h-[85vh] w-full max-w-3xl flex-col">
							<DialogHeader>
								<DialogTitle>{row.name}</DialogTitle>
								<DialogDescription>
									{log.cut
										? 'The end of the last run’s log. The start is left out.'
										: 'The last run’s log.'}
								</DialogDescription>
							</DialogHeader>
							{/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable by keyboard */}
							<pre tabIndex={0} className={PRE}>
								{log.text}
							</pre>
						</DialogContent>
					</Dialog>
				</>
			)}
		</section>
	);
}
