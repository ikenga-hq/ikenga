import { Clock, GitBranch } from 'lucide-react';
import { ListRow } from '@/components/ui/list-row';
import { usePaneStore } from '@/lib/panes/pane-store';
import { groupOf, rowState } from '@/shell/automations/groups';
import { useAutomations } from '@/shell/automations/use-automations';
import { EffectiveContextMenu } from '@/shell/menu/effective-context-menu';
import { StateMark } from '@/shell/notifications/needs-you-row';
import { SectionErrorRow } from '../section-error-row';
import type { ExplorerSectionContext } from '../section-registry';
import { SectionEmpty, SectionNote } from './section-empty';

const open = (path: string) => {
	const { focusedId, addTab } = usePaneStore.getState();
	addTab(focusedId, { kind: 'route', path });
};

/** Every automation on this computer: none of them records a project. */
export function AutomationsSection(_: ExplorerSectionContext) {
	const { rows, state, problems, refetch } = useAutomations();
	// Failed first; the rest as they come.
	const sorted = [...rows].sort(
		(a, b) => Number(groupOf(b) === 'failed') - Number(groupOf(a) === 'failed')
	);
	return (
		<div className="py-1">
			{problems.map((p) => (
				<SectionErrorRow
					key={p.what}
					message={p.what}
					detail={p.why}
					onRetry={refetch}
					actionLabel="Try again"
				/>
			))}
			{state === 'loading' && rows.length === 0 && <SectionNote>Reading…</SectionNote>}
			{state === 'ready' && rows.length === 0 && problems.length === 0 && (
				<SectionEmpty
					title="Nothing scheduled"
					action="Open automations"
					onAction={() => open('/automations')}
				>
					An automation runs an agent or a command on a clock.
				</SectionEmpty>
			)}
			{sorted.map((r) => {
				const word = rowState(r);
				return (
					<EffectiveContextMenu
						key={r.id}
						menuId="automations"
						// A-9: `run-now`, `pause-resume` and `open-definition` are left out:
						// their result has no place here, so they live on the page.
						builtinsNeedHandler
						handlers={{
							'open-last-log': () => open('/automations?view=runs'),
							'open-in-ngwa': () => open('/ngwa/installed'),
						}}
					>
						<ListRow
							size="sm"
							onActivate={() => open('/automations')}
							title={r.name}
							className="w-full gap-1.5 px-2"
						>
							{word === 'failed' ? (
								<StateMark kind="failed" />
							) : r.source === 'workflow' ? (
								<GitBranch aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
							) : (
								<Clock aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
							)}
							<span className="min-w-0 flex-1 truncate text-xs">{r.name}</span>
							<span className="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">
								{word ?? r.cronWords ?? 'workflow'}
							</span>
						</ListRow>
					</EffectiveContextMenu>
				);
			})}
		</div>
	);
}
