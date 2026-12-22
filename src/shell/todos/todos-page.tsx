// To-dos: what waits, what is under way and what is free to start, with the
// picked one beside the list. One project's by default, or every project's.

import { useQueryClient } from '@tanstack/react-query';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/components/ui/utils';
import { createTodo } from '@/lib/iyke/memory';
import { runCommand } from '@/lib/keymap/commands';
import { useShellStore } from '@/lib/shell/shell-store';
import { isRemoteWebSession } from '@/lib/tauri-cmd';
import { useNow } from '@/lib/use-now';
import { forgetText, keepText, keptText } from '@/lib/work-lists/kept-text';
import {
	invalidateTodos,
	projectScope,
	type TodoGroup,
	type TodoView,
	useTodoLists,
} from '@/lib/work-lists/todos';
import { ago, errorText, plural } from '@/lib/work-lists/words';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { CouldNotRead, Empty, Group, ItemRow, Notice, Reading } from '@/shell/work-lists/list';
import { NotHere } from '@/shell/work-lists/not-here';
import { ListPage } from '@/shell/work-lists/page';
import { FIELD } from '@/shell/work-lists/page';
import { hasDraft, markOf, TodoDetail } from './todo-detail';
import { type TodoChanges, useTodoChanges } from './use-todo-change';
import { needsYou, todoLine, useWho, type Who } from './who';

const GROUPS: readonly [Exclude<TodoGroup, 'closed'>, string][] = [
	['blocked', 'Blocked'],
	['in_progress', 'In progress'],
	['open', 'Open'],
];
const LEDE = 'What you and your agents still have to do.';

/** Which lists are on screen: the open project's (it follows a switch), one
 *  other, or every one. */
type Shown = { kind: 'current' } | { kind: 'all' } | { kind: 'one'; scope: string };

function GiveTo({
	label,
	text,
	seats,
	disabled,
	onPick,
}: {
	label: string;
	text: string;
	seats: readonly string[];
	disabled?: boolean;
	onPick: (name: string) => void;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<PanelButton kind="outline" aria-label={label} disabled={disabled}>
					{text}
					<ChevronDown aria-hidden className="ml-1.5 h-4 w-4" />
				</PanelButton>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="max-w-64 text-[13px]">
				<DropdownMenuItem onSelect={() => onPick('')}>Nobody</DropdownMenuItem>
				<DropdownMenuItem onSelect={() => onPick('you')}>You</DropdownMenuItem>
				{seats.map((s) => (
					<DropdownMenuItem key={s} onSelect={() => onPick(s)}>
						{s}
					</DropdownMenuItem>
				))}
				<DropdownMenuSeparator />
				<DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
					This only puts a name on it. It doesn’t tell the agent.
				</DropdownMenuLabel>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

const NEW = 'todo.new';

function AddTodo({
	scope,
	name,
	seats,
}: {
	scope: string;
	name: string;
	seats: readonly string[];
}) {
	const qc = useQueryClient();
	const [title, setTitle] = useState(() => keptText<string>(NEW) ?? '');
	const [holder, setHolder] = useState('');
	const [state, setState] = useState<{ adding: boolean; failed: string | null }>({
		adding: false,
		failed: null,
	});
	const type = (t: string) => {
		setTitle(t);
		if (t) keepText(NEW, t);
		else forgetText(NEW);
	};
	const add = async () => {
		if (!title.trim() || state.adding) return;
		setState({ adding: true, failed: null });
		try {
			await createTodo({ scope, title: title.trim(), assignee: holder });
			type('');
			setHolder('');
			setState({ adding: false, failed: null });
		} catch (e) {
			setState({ adding: false, failed: errorText(e) });
		}
		void invalidateTodos(qc, scope);
	};
	return (
		<form
			className="flex flex-col gap-1.5"
			onSubmit={(e) => {
				e.preventDefault();
				void add();
			}}
		>
			<div className="flex flex-wrap gap-2">
				<input
					className={cn(FIELD, 'h-8 min-w-40 flex-1')}
					aria-label="New to-do"
					placeholder={`Add a to-do to ${name}`}
					maxLength={300}
					value={title}
					onChange={(e) => type(e.target.value)}
				/>
				<GiveTo
					label={`Give the new to-do to: ${holder || 'nobody'}`}
					text={`Give to: ${holder || 'nobody'}`}
					seats={seats}
					onPick={setHolder}
				/>
				<PanelButton kind="primary" type="submit" disabled={!title.trim() || state.adding}>
					{state.adding ? 'Adding…' : 'Add'}
				</PanelButton>
			</div>
			{state.failed && (
				<p role="alert" className="text-[13px] text-[var(--danger-text)]">
					Not added: {state.failed} Your words are still here.
				</p>
			)}
		</form>
	);
}

function TodoRow({
	view,
	who,
	seats,
	changes,
	selected,
	projectName,
	now,
	onOpen,
}: {
	view: TodoView;
	who: Who;
	seats: readonly string[];
	changes: TodoChanges;
	selected: boolean;
	/** Named only when the list spans projects. */
	projectName: string | null;
	now: number;
	onOpen: () => void;
}) {
	const { todo } = view;
	const waits = needsYou(view, who);
	const problem = changes.problemOf(todo.id);
	const busy = changes.busy(todo.id);
	const line = hasDraft(todo.id) ? 'You have an edit that isn’t saved' : todoLine(view, who);
	return (
		<ItemRow
			id={todo.id}
			mark={markOf(view, waits, who.doing?.group === 'working' && view.group === 'in_progress')}
			title={todo.title}
			detail={projectName ? `${projectName} · ${line}` : line}
			problem={problem?.text}
			aside={ago(todo.updated_at, now)}
			selected={selected}
			onOpen={onOpen}
			action={
				problem ? (
					<PanelButton
						kind="outline"
						disabled={busy}
						aria-label={`Try again: ${todo.title}`}
						onClick={problem.again}
					>
						Try again
					</PanelButton>
				) : waits ? (
					<PanelButton
						kind="outline"
						aria-label={`Answer ${who.name}`}
						onClick={() => void runCommand({ command: 'needs-you.open', source: 'palette' })}
					>
						Answer
					</PanelButton>
				) : view.group === 'closed' ? (
					<PanelButton
						kind="quiet"
						disabled={busy}
						aria-label={`Reopen: ${todo.title}`}
						onClick={() => void changes.change(todo, { status: 'open' })}
					>
						Reopen
					</PanelButton>
				) : who.name === null ? (
					<GiveTo
						label={`Give “${todo.title}” to`}
						text="Give to"
						seats={seats}
						disabled={busy}
						onPick={(name) => name && void changes.change(todo, { assignee: name })}
					/>
				) : (
					<PanelButton
						kind="quiet"
						disabled={busy}
						aria-label={`Done: ${todo.title}`}
						onClick={() => void changes.change(todo, { status: 'done' })}
					>
						Done
					</PanelButton>
				)
			}
		/>
	);
}

function Lists({ first }: { first: string | null }) {
	const now = useNow(30_000);
	const projects = useShellStore((s) => s.projects);
	const activeId = useShellStore((s) => s.activeProjectId);
	const [shown, setShown] = useState<Shown>({ kind: 'current' });
	const [picked, setPicked] = useState<string | null>(first);
	const [closedOpen, setClosedOpen] = useState(false);
	const who = useWho();
	const changes = useTodoChanges();

	const all = [
		...projects.map((p) => ({ scope: projectScope(p.id), name: p.display_name })),
		{ scope: 'workspace', name: 'No project' },
	];
	const nameOf = (scope: string) => all.find((s) => s.scope === scope)?.name ?? scope;
	const current = projectScope(activeId);
	const one = shown.kind === 'one' ? shown.scope : current;
	const scopes = shown.kind === 'all' ? all : [{ scope: one, name: nameOf(one) }];
	const list = useTodoLists(scopes);

	const view = list.views.find((v) => v.todo.id === picked) ?? null;
	const closed = list.views.filter((v) => v.group === 'closed');
	const done = closed.filter((v) => v.todo.status === 'done').length;
	const cancelled = closed.length - done;
	const openCount = list.views.length - closed.length;
	const label = shown.kind === 'all' ? 'All projects' : nameOf(one);

	const row = (v: TodoView) => (
		<TodoRow
			key={v.todo.id}
			view={v}
			who={who.of(v.todo)}
			seats={v.todo.scope === current ? who.seats : []}
			changes={changes}
			selected={v.todo.id === view?.todo.id}
			projectName={shown.kind === 'all' ? nameOf(v.todo.scope) : null}
			now={now}
			onOpen={() => setPicked(v.todo.id)}
		/>
	);

	return (
		<ListPage
			testId="todos-page"
			title="To-dos"
			lede={LEDE}
			actions={
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<PanelButton kind="outline" aria-label={`Show to-dos from: ${label}`}>
							<span className="max-w-48 truncate">{label}</span>
							<ChevronDown aria-hidden className="ml-1.5 h-4 w-4" />
						</PanelButton>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="text-[13px]">
						{all.map((s) => (
							<DropdownMenuItem
								key={s.scope}
								onSelect={() =>
									setShown(
										s.scope === current ? { kind: 'current' } : { kind: 'one', scope: s.scope }
									)
								}
							>
								<span className="flex-1">{s.name}</span>
								{shown.kind !== 'all' && one === s.scope && <Check aria-label="Shown" />}
							</DropdownMenuItem>
						))}
						<DropdownMenuSeparator />
						<DropdownMenuItem onSelect={() => setShown({ kind: 'all' })}>
							<span className="flex-1">All projects</span>
							{shown.kind === 'all' && <Check aria-label="Shown" />}
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			}
			detailKey={view?.todo.id ?? null}
			onCloseDetail={() => setPicked(null)}
			detail={
				view && (
					<TodoDetail
						key={view.todo.id}
						view={view}
						who={who.of(view.todo)}
						waits={needsYou(view, who.of(view.todo))}
						seats={view.todo.scope === current ? who.seats : []}
						changes={changes}
						projectName={nameOf(view.todo.scope)}
						now={now}
						onOpen={setPicked}
					/>
				)
			}
		>
			<AddTodo
				scope={shown.kind === 'all' ? current : one}
				name={nameOf(shown.kind === 'all' ? current : one)}
				seats={shown.kind === 'all' || one === current ? who.seats : []}
			/>

			{list.missing.length > 0 && list.state !== 'failed' ? (
				<Notice
					tone="danger"
					title={`Couldn’t read the to-dos of ${list.missing.join(', ')}`}
					actions={
						<PanelButton kind="outline" onClick={list.retry}>
							Try again
						</PanelButton>
					}
				>
					The others are below. {list.problem}
				</Notice>
			) : (
				list.problem && (
					<CouldNotRead
						what="Couldn’t read your to-dos"
						why={list.problem}
						readAt={list.state === 'ready' ? list.readAt : undefined}
						now={now}
						onRetry={list.retry}
					/>
				)
			)}

			{list.state === 'loading' && <Reading what="your to-dos" />}
			{list.state === 'ready' && openCount === 0 && list.missing.length === 0 && (
				<Empty title="Nothing to do">
					Add one above. Agents add their own here too, and you both see the same list.
				</Empty>
			)}
			{GROUPS.map(([group, title]) => {
				const rows = list.views.filter((v) => v.group === group);
				if (rows.length === 0) return null;
				// Waiting on you comes first; the rest keep their order.
				rows.sort(
					(a, b) => Number(needsYou(b, who.of(b.todo))) - Number(needsYou(a, who.of(a.todo)))
				);
				return (
					<Group key={group} id={group} title={title} aside={rows.length}>
						{rows.map(row)}
					</Group>
				);
			})}
			{closed.length > 0 && (
				<div className="flex flex-col items-start gap-3">
					<PanelButton
						kind="quiet"
						aria-expanded={closedOpen}
						onClick={() => setClosedOpen(!closedOpen)}
					>
						<ChevronRight aria-hidden className={cn('mr-1.5 h-4 w-4', closedOpen && 'rotate-90')} />
						{[done > 0 && `${done} done`, cancelled > 0 && `${cancelled} cancelled`]
							.filter(Boolean)
							.join(', ')}
					</PanelButton>
					{closedOpen && (
						<div className="w-full">
							<Group id="closed" title="Finished" aside={plural(closed.length, 'to-do')}>
								{closed.map(row)}
							</Group>
						</div>
					)}
				</div>
			)}
		</ListPage>
	);
}

/** `first`: the to-do to open on, from a link. */
export function TodosPage({ first = null }: { first?: string | null }) {
	if (isRemoteWebSession()) {
		return (
			<ListPage
				testId="todos-page"
				title="To-dos"
				lede={LEDE}
				detail={null}
				detailKey={null}
				onCloseDetail={() => {}}
			>
				<NotHere what="To-dos" />
			</ListPage>
		);
	}
	return <Lists key={first} first={first} />;
}
