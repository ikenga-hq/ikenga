import { useQuery } from '@tanstack/react-query';
import { ListRow } from '@/components/ui/list-row';
import { usePaneStore } from '@/lib/panes/pane-store';
import { isRemoteWebSession } from '@/lib/tauri-cmd';
import { projectScope, todosQueryOptions, useProjectTodos } from '@/lib/work-lists/todos';
import { handToChi } from '@/shell/companion/companion-store';
import { EffectiveContextMenu } from '@/shell/menu/effective-context-menu';
import { StateMark } from '@/shell/notifications/needs-you-row';
import { useTodoChanges } from '@/shell/todos/use-todo-change';
import { inDesktopApp } from '@/shell/work-lists/not-here';
import { SectionErrorRow } from '../section-error-row';
import type { ExplorerSectionContext } from '../section-registry';
import { SectionEmpty, SectionNote } from './section-empty';

const isClosed = (status: string) => status === 'done' || status === 'cancelled';

/** Unfinished ones; nothing when they couldn't be read. */
export function useTodosCount(projectId: string): number | undefined {
	const { data } = useQuery({
		...todosQueryOptions(projectScope(projectId)),
		enabled: !isRemoteWebSession(),
	});
	return data?.filter((t) => !isClosed(t.status)).length;
}

function openTodos(id?: string) {
	const { focusedId, addTab } = usePaneStore.getState();
	addTab(focusedId, {
		kind: 'route',
		path: id ? `/todos?todo=${encodeURIComponent(id)}` : '/todos',
	});
}

function List({ projectId }: ExplorerSectionContext) {
	const list = useProjectTodos(projectId);
	const changes = useTodoChanges();
	const views = list.views.filter((v) => v.group !== 'closed');

	const failed = list.problem && (
		<SectionErrorRow
			message="Couldn't read your to-dos"
			detail={list.problem}
			onRetry={list.retry}
			actionLabel="Try again"
		/>
	);
	if (list.state === 'failed') return failed;
	if (list.state === 'loading') return <SectionNote>Reading…</SectionNote>;
	return (
		<div className="py-1">
			{failed}
			{views.length === 0 && !failed && (
				<SectionEmpty title="Nothing to do" action="Open to-dos" onAction={() => openTodos()}>
					What you and your agents still have to do in this project.
				</SectionEmpty>
			)}
			{views.map(({ todo, group }) => {
				const problem = changes.problemOf(todo.id);
				return (
					<EffectiveContextMenu
						key={todo.id}
						menuId="todos"
						// A-9: `open-source` is left out: to-dos carry no source-file
						// reference, so it could only open the to-dos page.
						builtinsNeedHandler
						handlers={{
							'toggle-done': () => void changes.change(todo, { status: 'done' }),
							'hand-to-chi': () => handToChi(todo.title),
						}}
					>
						<ListRow
							size="sm"
							onActivate={() => openTodos(todo.id)}
							title={problem?.text ?? todo.title}
							className="w-full gap-2 px-2"
						>
							<StateMark kind={group === 'blocked' ? 'parked' : 'done'} />
							<span className="flex-1 truncate text-xs">{todo.title}</span>
							{(problem || group !== 'open') && (
								<span className="shrink-0 text-xs text-muted-foreground">
									{problem ? 'not saved' : group === 'blocked' ? 'blocked' : 'in progress'}
								</span>
							)}
						</ListRow>
					</EffectiveContextMenu>
				);
			})}
		</div>
	);
}

export function TodosSection(props: ExplorerSectionContext) {
	return isRemoteWebSession() ? <SectionNote>{inDesktopApp('To-dos')}</SectionNote> : <List {...props} />;
}
