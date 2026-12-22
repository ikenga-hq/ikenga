// One to-do: what it is, what it waits for, who has it, and editing its words.
// An edit keeps its text through a failed save, a closed tab and an agent
// changing the same words meanwhile.

import { useQueryClient } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { type ReactNode, useEffect, useId, useState } from 'react';
import { cn } from '@/components/ui/utils';
import {
	ChangedError,
	type Todo,
	type TodoPatch,
	type TodoStatus,
	updateTodo,
} from '@/lib/iyke/memory';
import { forgetText, keepText, keptText } from '@/lib/work-lists/kept-text';
import { invalidateTodos, STATUS_WORD, statusWord, type TodoView } from '@/lib/work-lists/todos';
import { dayAndTime, errorText, writerName } from '@/lib/work-lists/words';
import { personOnly } from '@/lib/person-only';
import { PanelButton } from '@/components/ui/panel-button';
import { StateMark } from '@/shell/notifications/needs-you-row';
import { Notice } from '@/shell/work-lists/list';
import { FIELD, Facts } from '@/shell/work-lists/page';
import type { TodoChanges } from './use-todo-change';
import type { Who } from './who';

export function markOf(v: TodoView, waits: boolean, working: boolean): ReactNode {
	return (
		<StateMark
			kind={
				waits
					? 'waiting'
					: v.group === 'blocked' || v.todo.status === 'cancelled'
						? 'parked'
						: working
							? 'working'
							: 'done'
			}
		/>
	);
}

interface Draft {
	title: string;
	body: string;
	/** What it was typed over. */
	from: { title: string; body: string };
}
const draftKey = (id: string) => `todo.${id}`;
export const hasDraft = (id: string) => keptText<Draft>(draftKey(id)) !== null;
const words = (t: Todo) => ({ title: t.title, body: t.body ?? '' });
const same = (a: Draft['from'], b: Draft['from']) => a.title === b.title && a.body === b.body;

function Editor({
	todo,
	draft,
	onChange,
	onClose,
}: {
	todo: Todo;
	draft: Draft;
	onChange: (d: Draft) => void;
	onClose: () => void;
}) {
	const id = useId();
	const qc = useQueryClient();
	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState<string | null>(null);
	const [stored, setStored] = useState(words(todo));
	// What is stored now, by the list or by a refused save.
	useEffect(() => setStored({ title: todo.title, body: todo.body ?? '' }), [todo.title, todo.body]);
	const changed = !same(stored, draft.from) && !same(stored, draft);
	const who = writerName(todo.updated_by);

	const save = async (over: Draft['from']) => {
		const patch: TodoPatch = {};
		if (draft.title !== over.title) patch.title = draft.title.trim();
		if (draft.body !== over.body) patch.body = draft.body;
		if (Object.keys(patch).length === 0) return onClose();
		setSaving(true);
		setFailed(null);
		try {
			await updateTodo({ ...todo, ...over }, patch);
			onClose();
		} catch (e) {
			if (e instanceof ChangedError && e.current) setStored(words(e.current as Todo));
			else setFailed(e instanceof ChangedError ? 'It was removed meanwhile.' : errorText(e));
		} finally {
			setSaving(false);
			void invalidateTodos(qc, todo.scope);
		}
	};

	return (
		<form
			className="flex flex-col gap-3"
			onSubmit={(e) => {
				e.preventDefault();
				if (!changed && draft.title.trim() && !saving) void save(draft.from);
			}}
		>
			{changed && (
				<Notice
					tone="warn"
					title={
						who && who !== 'you'
							? `${who} changed this while you were editing`
							: 'This to-do changed while you were editing'
					}
					actions={
						<>
							<PanelButton kind="outline" disabled={saving} onClick={() => void save(stored)}>
								Keep mine
							</PanelButton>
							<PanelButton kind="quiet" disabled={saving} onClick={onClose}>
								Keep theirs
							</PanelButton>
						</>
					}
				>
					<p>Nothing is overwritten until you choose. It now says:</p>
					<p className="pt-1 text-foreground">{stored.title}</p>
					{stored.body && <p className="whitespace-pre-wrap">{stored.body}</p>}
				</Notice>
			)}
			<div className="flex flex-col gap-1.5">
				<label htmlFor={`${id}-t`} className="text-xs text-muted-foreground">
					To-do
				</label>
				<input
					id={`${id}-t`}
					// biome-ignore lint/a11y/noAutofocus: Edit was just pressed
					autoFocus
					maxLength={300}
					className={cn(FIELD, 'h-8')}
					value={draft.title}
					onChange={(e) => onChange({ ...draft, title: e.target.value })}
				/>
			</div>
			<div className="flex flex-col gap-1.5">
				<label htmlFor={`${id}-b`} className="text-xs text-muted-foreground">
					Notes
				</label>
				<textarea
					id={`${id}-b`}
					rows={6}
					className={cn(FIELD, 'resize-y py-2 leading-relaxed')}
					value={draft.body}
					onChange={(e) => onChange({ ...draft, body: e.target.value })}
				/>
			</div>
			{failed && (
				<p role="alert" className="text-[13px] text-[var(--danger-text)]">
					Not saved: {failed} Your words are kept here.
				</p>
			)}
			{!changed && (
				<div className="flex items-center gap-2">
					<PanelButton kind="outline" type="submit" disabled={saving || !draft.title.trim()}>
						{saving ? 'Saving…' : failed ? 'Try again' : 'Save'}
					</PanelButton>
					<PanelButton {...personOnly} kind="quiet" disabled={saving} onClick={onClose}>
						Discard changes
					</PanelButton>
				</div>
			)}
		</form>
	);
}

export function TodoDetail({
	view,
	who,
	waits,
	seats,
	changes,
	projectName,
	now,
	onOpen,
}: {
	view: TodoView;
	who: Who;
	waits: boolean;
	seats: readonly string[];
	changes: TodoChanges;
	projectName: string;
	now: number;
	onOpen: (id: string) => void;
}) {
	const { todo, waitsFor } = view;
	const id = useId();
	const [draft, setDraft] = useState<Draft | null>(() => keptText<Draft>(draftKey(todo.id)));
	const edit = (d: Draft | null) => {
		setDraft(d);
		if (d) keepText(draftKey(todo.id), d);
		else forgetText(draftKey(todo.id));
	};
	const problem = changes.problemOf(todo.id);
	const busy = changes.busy(todo.id);
	const closed = view.group === 'closed';
	const holders = [...new Set(['you', ...seats, ...(who.name ? [who.name] : [])])];
	const known = todo.status in STATUS_WORD;

	return (
		<>
			{draft ? (
				<Editor todo={todo} draft={draft} onChange={edit} onClose={() => edit(null)} />
			) : (
				<>
					<div className="flex flex-col gap-1.5">
						<h2 className="text-base font-semibold leading-snug text-foreground [overflow-wrap:anywhere]">
							{todo.title}
						</h2>
						<p className="flex items-center gap-2 text-xs text-foreground">
							{markOf(view, waits, who.doing?.group === 'working' && view.group === 'in_progress')}
							{waits
								? 'Needs you'
								: view.group === 'blocked' && todo.status === 'open'
									? 'Open, blocked for now'
									: statusWord(todo.status)}
						</p>
					</div>
					{todo.body && (
						<p className="whitespace-pre-wrap text-[13px] leading-relaxed text-foreground [overflow-wrap:anywhere]">
							{todo.body}
						</p>
					)}
				</>
			)}

			{problem && (
				<Notice
					tone="danger"
					title={problem.text}
					actions={
						<PanelButton kind="outline" disabled={busy} onClick={problem.again}>
							Try again
						</PanelButton>
					}
				/>
			)}

			{(waitsFor || view.waitsForUnknown) && (
				<section className="flex flex-col gap-1.5">
					<h3 className="text-sm font-semibold text-foreground">Waits for</h3>
					{waitsFor ? (
						<button
							type="button"
							onClick={() => onOpen(waitsFor.id)}
							className="flex items-center gap-2 border-t border-border-soft py-2 text-left text-[13px] text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
						>
							<span className="min-w-0 flex-1">
								{waitsFor.title}
								<span className="block text-xs text-muted-foreground">
									{statusWord(waitsFor.status)}
									{waitsFor.assignee && `, ${writerName(waitsFor.assignee)} has it`}
								</span>
							</span>
							<ChevronRight aria-hidden className="h-4 w-4 text-muted-foreground" />
						</button>
					) : (
						<p className="text-[13px] text-muted-foreground">
							A to-do that isn’t in this list, so whether it’s done isn’t known here.
						</p>
					)}
				</section>
			)}

			<div className="flex flex-col gap-1.5">
				<label htmlFor={`${id}-s`} className="text-xs text-muted-foreground">
					Status
				</label>
				<select
					id={`${id}-s`}
					className={cn(FIELD, 'h-8')}
					value={todo.status}
					disabled={busy}
					onChange={(e) => void changes.change(todo, { status: e.target.value as TodoStatus })}
				>
					{!known && <option value={todo.status}>{todo.status}</option>}
					{Object.entries(STATUS_WORD).map(([value, word]) => (
						<option key={value} value={value}>
							{word}
						</option>
					))}
				</select>
			</div>
			<div className="flex flex-col gap-1.5">
				<label htmlFor={`${id}-w`} className="text-xs text-muted-foreground">
					Who has it
				</label>
				<select
					id={`${id}-w`}
					className={cn(FIELD, 'h-8')}
					value={who.name ?? ''}
					disabled={busy}
					aria-describedby={`${id}-n`}
					onChange={(e) => void changes.change(todo, { assignee: e.target.value })}
				>
					<option value="">Nobody</option>
					{holders.map((name) => (
						<option key={name} value={name}>
							{name === 'you' ? 'You' : name}
						</option>
					))}
				</select>
				<p id={`${id}-n`} className="text-xs text-muted-foreground">
					This only puts a name on it. It doesn’t tell the agent.
				</p>
			</div>

			<Facts
				rows={[
					['Project', projectName],
					['Added by', writerName(todo.created_by) ?? 'Not recorded'],
					['Added', dayAndTime(todo.created_at, now)],
					todo.completed_at ? ['Done', dayAndTime(todo.completed_at, now)] : null,
					todo.tags.length > 0 ? ['Tags', todo.tags.join(', ')] : null,
				]}
			/>

			{!draft && (
				<div className="flex flex-wrap items-center gap-2">
					{!closed && (
						<PanelButton
							kind="outline"
							disabled={busy}
							onClick={() => void changes.change(todo, { status: 'done' })}
						>
							Done
						</PanelButton>
					)}
					<PanelButton kind="outline" onClick={() => edit({ ...words(todo), from: words(todo) })}>
						Edit
					</PanelButton>
					<PanelButton
						kind="quiet"
						disabled={busy}
						onClick={() => void changes.change(todo, { status: closed ? 'open' : 'cancelled' })}
					>
						{closed ? 'Reopen' : 'Cancel to-do'}
					</PanelButton>
				</div>
			)}
		</>
	);
}
