// The to-dos page: its four states, and changes that can't be stored as asked.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Todo } from '@/lib/iyke/memory';

const m = vi.hoisted(() => ({
	remote: false,
	list: vi.fn(),
	update: vi.fn(),
	create: vi.fn(),
	run: vi.fn(),
}));
vi.mock('@/lib/iyke/memory', async (orig) => ({
	...(await orig<typeof import('@/lib/iyke/memory')>()),
	listTodos: m.list,
	updateTodo: m.update,
	createTodo: m.create,
	listenTodoChanges: () => Promise.resolve(() => {}),
}));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	isRemoteWebSession: () => m.remote,
	listen: () => Promise.resolve(() => {}),
}));
vi.mock('@/lib/keymap/commands', async (orig) => ({
	...(await orig<typeof import('@/lib/keymap/commands')>()),
	runCommand: m.run,
}));
vi.mock('./who', async (orig) => ({
	...(await orig<typeof import('./who')>()),
	useWho: () => ({
		of: (t: Todo) => ({
			name: t.assignee,
			doing:
				t.assignee === '@lead' ? { group: 'needs', requests: [{ id: 1 }], word: '2 min' } : null,
		}),
		seats: ['@lead', '@docs'],
	}),
}));

import { ChangedError } from '@/lib/iyke/memory';
import { useShellStore } from '@/lib/shell/shell-store';
import type { Project } from '@/lib/tauri-cmd';
import { useToastStore } from '@/lib/toast';
import { TodosPage } from './todos-page';

const todo = (id: string, more: Partial<Todo> = {}): Todo => ({
	id,
	scope: 'project:a',
	title: `Title ${id}`,
	body: null,
	status: 'open',
	tags: [],
	blocker_id: null,
	assignee: null,
	created_at: 1,
	updated_at: 1,
	completed_at: null,
	...more,
});
function mount(first: string | null = null) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<TodosPage first={first} />
		</QueryClientProvider>
	);
}
const row = (id: string) => within(document.querySelector<HTMLElement>(`[data-row="${id}"]`)!);
const group = (id: string) => document.querySelector<HTMLElement>(`[data-group="${id}"]`);
const user = userEvent.setup();

beforeEach(() => {
	localStorage.clear();
	for (const f of [m.list, m.update, m.create, m.run]) f.mockReset();
	m.remote = false;
	m.update.mockResolvedValue({});
	m.create.mockResolvedValue({ id: 'new' });
	useToastStore.setState({ queue: [] });
	useShellStore.setState({
		projects: [
			{ id: 'a', display_name: 'Label Ops', root_path: '/a' },
			{ id: 'b', display_name: 'Splits', root_path: '/b' },
		] as Project[],
		activeProjectId: 'a',
	});
});
afterEach(cleanup);

describe('states', () => {
	it('loading, empty and failed never look alike', async () => {
		m.list.mockReturnValue(new Promise(() => {}));
		mount();
		expect(screen.getByText('Reading your to-dos…')).toBeTruthy();
		expect(screen.queryByText('Nothing to do')).toBeNull();
		cleanup();

		m.list.mockResolvedValue({ todos: [] });
		mount();
		expect(await screen.findByText('Nothing to do')).toBeTruthy();
		cleanup();

		m.list.mockRejectedValue(new Error('database is locked'));
		mount();
		expect(await screen.findByText('Couldn’t read your to-dos')).toBeTruthy();
		expect(screen.getByText(/database is locked/)).toBeTruthy();
		expect(screen.queryByText('Nothing to do')).toBeNull();
		m.list.mockResolvedValue({ todos: [todo('1')] });
		await user.click(screen.getByRole('button', { name: 'Try again' }));
		expect(await screen.findByText('Title 1')).toBeTruthy();
		expect(screen.queryByText('Couldn’t read your to-dos')).toBeNull();
	});

	it('in a browser it says to-dos are elsewhere, and asks nothing', () => {
		m.remote = true;
		mount();
		expect(screen.getByText('To-dos are in the desktop app')).toBeTruthy();
		expect(screen.queryByRole('textbox')).toBeNull();
		expect(m.list).not.toHaveBeenCalled();
	});

	it('all projects: one that fails is named and the others show', async () => {
		m.list.mockImplementation(async ({ scope }: { scope: string }) => {
			if (scope === 'project:b') throw new Error('nope');
			return { todos: scope === 'project:a' ? [todo('1')] : [] };
		});
		mount();
		await screen.findByText('Title 1');
		await user.click(screen.getByRole('button', { name: /Show to-dos from/ }));
		await user.click(screen.getByRole('menuitem', { name: 'All projects' }));
		expect(await screen.findByText('Couldn’t read the to-dos of Splits')).toBeTruthy();
		expect(screen.getByText('Title 1')).toBeTruthy();
	});
});

it('groups them, and one whose agent waits on you comes first with Answer', async () => {
	m.list.mockResolvedValue({
		todos: [
			todo('free'),
			todo('waits', { blocker_id: 'free', updated_at: 9 }),
			todo('ask', { status: 'blocked', assignee: '@lead' }),
			todo('old', { status: 'done' }),
		],
	});
	mount();
	await screen.findByText('Title free');
	const blocked = [...group('blocked')!.querySelectorAll('[data-row]')].map(
		(r) => (r as HTMLElement).dataset.row
	);
	expect(blocked).toEqual(['ask', 'waits']);
	expect(row('waits').getByText('Nobody has it. Waits for “Title free”')).toBeTruthy();
	expect(row('free').getByText('Nobody has it. One to-do waits for this')).toBeTruthy();
	await user.click(row('ask').getByRole('button', { name: 'Answer @lead' }));
	expect(m.run).toHaveBeenCalledWith(expect.objectContaining({ command: 'needs-you.open' }));
	expect(screen.queryByText('Title old')).toBeNull();
	await user.click(screen.getByRole('button', { name: '1 done' }));
	expect(row('old').getByRole('button', { name: 'Reopen: Title old' })).toBeTruthy();
});

describe('changing one', () => {
	const mine = todo('1', { assignee: 'you' });

	it('Done can be undone', async () => {
		m.list.mockResolvedValue({ todos: [mine] });
		mount();
		await screen.findByText('Title 1');
		await user.click(row('1').getByRole('button', { name: 'Done: Title 1' }));
		expect(m.update).toHaveBeenCalledWith(mine, { status: 'done' });
		await waitFor(() => expect(useToastStore.getState().queue[0]?.action?.label).toBe('Undo'));
		void useToastStore.getState().queue[0]!.action!.run();
		expect(m.update).toHaveBeenLastCalledWith({ ...mine, status: 'done' }, { status: 'open' });
	});

	it('an agent got there first: it says so even as the row leaves, and can be insisted on', async () => {
		const now = { ...mine, status: 'cancelled' as const, updated_by: '@docs' };
		m.list.mockResolvedValue({ todos: [mine] });
		m.update.mockRejectedValueOnce(new ChangedError('changed', now));
		mount();
		await screen.findByText('Title 1');
		m.list.mockResolvedValue({ todos: [now] });
		await user.click(row('1').getByRole('button', { name: 'Done: Title 1' }));
		await waitFor(() => expect(screen.queryByText('Title 1')).toBeNull());
		const said = useToastStore.getState().queue[0]!;
		expect(said.label).toBe(
			'“Title 1”: couldn’t mark it done. @docs changed it to “cancelled” meanwhile.'
		);
		void said.action!.run();
		// This time it says it saw "cancelled".
		expect(m.update).toHaveBeenLastCalledWith(now, { status: 'done' });
	});

	it('an agent that did the same thing first is no problem', async () => {
		m.list.mockResolvedValue({ todos: [mine] });
		m.update.mockRejectedValueOnce(new ChangedError('changed', { ...mine, status: 'done' }));
		mount();
		await screen.findByText('Title 1');
		await user.click(row('1').getByRole('button', { name: 'Done: Title 1' }));
		await waitFor(() => expect(m.list.mock.calls.length).toBeGreaterThan(1));
		expect(useToastStore.getState().queue).toEqual([]);
		expect(screen.queryByRole('alert')).toBeNull();
	});

	it('a change that failed stays on its row and can be tried again', async () => {
		m.list.mockResolvedValue({ todos: [mine] });
		m.update.mockRejectedValueOnce(new Error('disk is full'));
		mount();
		await screen.findByText('Title 1');
		await user.click(row('1').getByRole('button', { name: 'Done: Title 1' }));
		expect(await row('1').findByText('Couldn’t mark it done. disk is full')).toBeTruthy();
		await user.click(row('1').getByRole('button', { name: 'Try again: Title 1' }));
		expect(m.update).toHaveBeenLastCalledWith(mine, { status: 'done' });
	});
});

describe('words someone typed', () => {
	it('a to-do that couldn’t be added keeps its text, also after leaving the page', async () => {
		m.list.mockResolvedValue({ todos: [] });
		m.create.mockRejectedValueOnce(new Error('disk is full'));
		mount();
		const box = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'New to-do' });
		await user.type(box(), 'Call the label{Enter}');
		expect(await screen.findByText(/Not added: disk is full/)).toBeTruthy();
		expect(box().value).toBe('Call the label');
		cleanup();
		mount();
		expect(box().value).toBe('Call the label');
		await user.type(box(), '{Enter}');
		await waitFor(() => expect(box().value).toBe(''));
		expect(m.create).toHaveBeenLastCalledWith({
			scope: 'project:a',
			title: 'Call the label',
			assignee: '',
		});
	});

	it('an edit meets an agent’s edit: both are shown and the person chooses', async () => {
		const before = todo('1', { body: 'old notes' });
		m.list.mockResolvedValue({ todos: [before] });
		mount('1');
		await user.click(await screen.findByRole('button', { name: 'Edit' }));
		const notes = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Notes' });
		await user.clear(notes());
		await user.type(notes(), 'my notes');
		const theirs = { ...before, body: 'their notes', updated_by: '@docs' };
		m.update.mockRejectedValueOnce(new ChangedError('changed', theirs));
		await user.click(screen.getByRole('button', { name: 'Save' }));
		expect(await screen.findByText('their notes')).toBeTruthy();
		expect(notes().value).toBe('my notes');
		expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();

		m.list.mockResolvedValue({ todos: [theirs] });
		await user.click(screen.getByRole('button', { name: 'Keep mine' }));
		const [seen, patch] = m.update.mock.lastCall!;
		expect(seen.body).toBe('their notes');
		expect(patch).toEqual({ body: 'my notes' });
	});

	it('a failed or unfinished edit is still there after closing the page', async () => {
		m.list.mockResolvedValue({ todos: [todo('1')] });
		m.update.mockRejectedValue(new Error('down'));
		mount('1');
		await user.click(await screen.findByRole('button', { name: 'Edit' }));
		const title = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'To-do' });
		await user.type(title(), ' better');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		expect(await screen.findByText(/Not saved: down/)).toBeTruthy();
		cleanup();
		mount();
		expect(await screen.findByText('You have an edit that isn’t saved')).toBeTruthy();
		await user.click(screen.getByText('Title 1'));
		expect(title().value).toBe('Title 1 better');
	});
});

it('works from the keyboard: arrows, Enter opens, Escape goes back to the row', async () => {
	m.list.mockResolvedValue({ todos: [todo('1', { updated_at: 2 }), todo('2')] });
	mount();
	await screen.findByText('Title 1');
	const open = (id: string) => document.querySelector<HTMLElement>(`[data-row-open="${id}"]`)!;
	open('1').focus();
	await user.keyboard('{ArrowDown}');
	expect(document.activeElement).toBe(open('2'));
	await user.keyboard('{Enter}');
	const panel = screen.getByRole('complementary', { name: 'Details' });
	expect(document.activeElement).toBe(panel);
	await user.keyboard('{Escape}');
	expect(screen.queryByRole('complementary')).toBeNull();
	expect(document.activeElement).toBe(open('2'));
});
