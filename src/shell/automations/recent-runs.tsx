// The latest runs, under the schedules. A run that is a conversation opens as
// one (docs/chat/spec.md §9.3). Shown only while conversations are on.

import { useQuery } from '@tanstack/react-query';

import { Button } from '@/components/ui/button';
import { formatRelativeTime } from '@/lib/relative-time';
import { type ChiCacheRow, chiList } from '@/lib/tauri-cmd';
import { EngineLogo } from '@/conversation/engine-logo';
import { openConversation } from '@/shell/conversations/open';
import { useConversationsEnabled } from '@/shell/conversations/store';
import { honestRpcError } from '@/lib/transport/unavailable';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { Notice } from '@/shell/work-lists/list';

const LIMIT = 15;

const STATUS: Record<string, string> = {
	awaiting_auth: 'needs you',
	done: 'finished',
};

function when(row: ChiCacheRow): string {
	const at = Date.parse(row.last_seen_at ?? row.ended_at ?? row.started_at ?? '');
	return Number.isFinite(at) ? formatRelativeTime(at) : '';
}

export function RecentRuns() {
	const enabled = useConversationsEnabled();
	const query = useQuery({
		queryKey: ['automations', 'recent-runs'] as const,
		queryFn: () => chiList(null, LIMIT),
		enabled,
		retry: false,
		staleTime: 10_000,
	});
	if (enabled && query.isError && !query.data) {
		return (
			<Notice
				tone="danger"
				title="Couldn’t read the recent runs"
				actions={
					<PanelButton kind="outline" onClick={() => void query.refetch()}>
						Try again
					</PanelButton>
				}
			>
				{honestRpcError(query.error)}
			</Notice>
		);
	}
	if (!enabled || !query.data || query.data.length === 0) return null;
	return (
		<section aria-labelledby="automations-recent-runs" className="rounded-lg border border-border">
			<h2
				id="automations-recent-runs"
				className="m-0 border-b border-border px-4 py-2.5 text-sm font-semibold"
			>
				Recent runs
			</h2>
			<ul className="m-0 list-none p-0">
				{query.data.map((r) => {
					const name = r.brief || r.run_id;
					return (
						<li
							key={r.run_id}
							className="flex min-h-10 items-center gap-2 border-b border-border px-4 py-1.5 text-xs last:border-b-0"
						>
							<EngineLogo engine={r.engine_id} />
							<span className="min-w-0 flex-1 truncate text-foreground" title={name}>
								{name}
							</span>
							<span className="shrink-0 text-muted-foreground">
								{[STATUS[r.status] ?? r.status, when(r)].filter(Boolean).join(', ')}
							</span>
							{r.owner === 'conversation' && (
								<Button
									type="button"
									size="sm"
									variant="outline"
									aria-label={`Open ${name}`}
									onClick={() => openConversation(r.run_id)}
								>
									Open
								</Button>
							)}
						</li>
					);
				})}
			</ul>
		</section>
	);
}
