// The Needs you button and panel: one list feeding both, every row reachable
// and answerable from the keyboard, and a refused answer never lost.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationRow } from '@/lib/tauri-cmd';

const mocks = vi.hoisted(() => ({
	notificationsList: vi.fn(),
	notificationsMarkRead: vi.fn(),
	permissionDecide: vi.fn(),
	seatsList: vi.fn(),
	navigateFocused: vi.fn(),
	addTab: vi.fn(),
	spendingAnswer: vi.fn(),
	serviceRequest: vi.fn(),
	serviceAnswer: vi.fn(),
}));

vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	notificationsList: mocks.notificationsList,
	notificationsMarkRead: mocks.notificationsMarkRead,
	notificationsMuteState: () => Promise.resolve({ muted: [], mutable: [] }),
	seatsList: mocks.seatsList,
	spendingAnswer: mocks.spendingAnswer,
	serviceRequest: mocks.serviceRequest,
	serviceAnswer: mocks.serviceAnswer,
	listen: () => Promise.resolve(() => {}),
}));
vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	accessStatus: () => Promise.resolve(null),
	accessRoutingGet: () => Promise.resolve(null),
	permissionDecide: mocks.permissionDecide,
}));

import { runCommand } from '@/lib/keymap/commands';
import { usePaneStore } from '@/lib/panes/pane-store';
import { OPEN_NOTIFICATIONS_EVENT } from '@/lib/pwa/deeplink';
import { orderNeedsYou } from '@/lib/queries/needs-you';
import { queryClient } from '@/lib/query-client';
import { useShellStore } from '@/lib/shell/shell-store';
import type { Project } from '@/lib/tauri-cmd';
import { resetConversationsForTests } from '@/shell/conversations/store';
import { setHostDecideBlock } from './actions';
import { NeedsYouButton } from './needs-you';
import { TimeLeft } from './needs-you-row';

const NOW = Date.now();
const MIN = 60_000;

function row(o: Partial<NotificationRow>): NotificationRow {
	return {
		id: 1,
		kind: 'permission',
		title: 'Claude wants to run a command',
		body: 'clipped…',
		action: null,
		source: 'iyke.hooks',
		dedupeKey: null,
		count: 1,
		createdAt: NOW,
		updatedAt: NOW,
		readAt: null,
		resolvedAt: null,
		projectId: null,
		...o,
	};
}

const LONG = `git push origin ${'x'.repeat(200)} && rm -rf ./build`;

/** Answerable here: held by the hooks gate. */
const GATED = row({
	id: 11,
	projectId: 'p1',
	createdAt: NOW - MIN,
	action: {
		kind: 'permission.decide',
		requestId: 'r-11',
		terminalId: 't-1',
		ask: { tool: 'Bash', text: LONG, clipped: false, says: 'Pushes the branch', cwd: '/repo' },
	} as never,
});
/** Asked in a terminal: only the terminal can answer. */
const IN_TERMINAL = row({
	id: 12,
	projectId: 'p2',
	createdAt: NOW - 4 * MIN,
	dedupeKey: 'permission:terminal:t-2',
	action: {
		kind: 'open.terminal',
		terminalId: 't-2',
		ask: { tool: 'Bash', text: 'git status', clipped: false, says: null, cwd: null },
	} as never,
});
const FAILED = row({
	id: 13,
	kind: 'run_failed',
	title: 'nightly failed',
	body: '429 from registry',
	createdAt: NOW - 60 * MIN,
	action: { kind: 'open.chi_run', runId: 'run-1' } as never,
});

let served: NotificationRow[];
let client: QueryClient;

function mount() {
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return rtlRender(
		<QueryClientProvider client={client}>
			<button type="button">elsewhere</button>
			<NeedsYouButton />
		</QueryClientProvider>
	);
}
const button = () => screen.getByTestId('needs-you-button');
const rowEl = (id: number) =>
	document.querySelector<HTMLElement>(`[data-needs-you-row="${id}"]`) as HTMLElement;
const refresh = () => act(() => client.invalidateQueries({ queryKey: ['notifications'] }));

beforeEach(() => {
	for (const fn of Object.values(mocks)) fn.mockReset();
	queryClient.clear();
	served = [GATED, IN_TERMINAL, FAILED];
	mocks.notificationsList.mockImplementation((o: { needsYou?: boolean }) =>
		Promise.resolve(o.needsYou ? served : [])
	);
	mocks.notificationsMarkRead.mockImplementation((ids: number[]) => {
		served = served.filter((r) => !ids.includes(r.id));
		return Promise.resolve(ids.length);
	});
	mocks.permissionDecide.mockImplementation((id: number) => {
		served = served.filter((r) => r.id !== id);
		return Promise.resolve({});
	});
	mocks.seatsList.mockResolvedValue([]);
	setHostDecideBlock(null);
	usePaneStore.setState({ navigateFocused: mocks.navigateFocused, addTab: mocks.addTab });
	useShellStore.setState({
		projects: [
			{ id: 'p1', display_name: 'Label Ops' },
			{ id: 'p2', display_name: 'Splits' },
		] as Project[],
		activeProjectId: 'p1',
	});
});
afterEach(cleanup);

async function open(says = '3 need you') {
	const user = userEvent.setup();
	mount();
	await waitFor(() => expect(button().textContent).toBe(says));
	await user.click(button());
	await waitFor(() => expect(rowEl(served[0]!.id)).toBeTruthy());
	return user;
}

describe('the count', () => {
	it('is the number of rows the panel shows, in every project', async () => {
		await open();
		expect(document.querySelectorAll('[data-needs-you-row]')).toHaveLength(3);
		served = [IN_TERMINAL];
		await refresh();
		await waitFor(() => expect(button().textContent).toBe('1 needs you'));
		expect(document.querySelectorAll('[data-needs-you-row]')).toHaveLength(1);
	});

	it('tells nothing waiting, still reading and unreadable apart', async () => {
		const settle: ((rows: NotificationRow[]) => void)[] = [];
		mocks.notificationsList.mockImplementation(() => new Promise((r) => settle.push(r)));
		mount();
		expect(button().textContent).toBe('Checking…');
		await act(async () => {
			for (const answer of settle) answer([]);
		});
		await waitFor(() => expect(button().textContent).toBe('Nothing waiting'));
		cleanup();
		mocks.notificationsList.mockRejectedValue(new Error('database is locked'));
		mount();
		await waitFor(() => expect(button().textContent).toBe("Can't check"));
		await userEvent.click(button());
		expect((await screen.findByRole('alert')).textContent).toContain('database is locked');
		expect(screen.queryByText('Nothing is waiting on you.')).toBeNull();
	});

	it('puts requests first and the longest wait on top', () => {
		expect(orderNeedsYou([FAILED, GATED, IN_TERMINAL]).map((r) => r.id)).toEqual([12, 11, 13]);
	});
});

describe('a request', () => {
	it('shows the whole command, and what Claude says about it apart from it', async () => {
		await open();
		const r = within(rowEl(11));
		expect(r.getByText(LONG)).toBeTruthy();
		expect(r.getByText('Claude says: Pushes the branch')).toBeTruthy();
		expect(r.getByText('In Label Ops · /repo')).toBeTruthy();
		expect(
			r.getByText(/^[34] min left to answer here\. After that, answer in the terminal\.$/)
		).toBeTruthy();
	});

	const HOUR = 60 * MIN;
	it.each([
		[
			'a terminal’s',
			'permission:hook:h1',
			4 * MIN,
			/left to answer here\. After that, answer in the terminal\.$/,
		],
		[
			'a conversation’s',
			'permission:session:s1:r1',
			12 * HOUR,
			/^About 12 hours left to answer\. After that it counts as Deny\.$/,
		],
		[
			'an engine thread’s',
			'permission:acp:th:r1',
			4 * MIN,
			/left to answer\. After that it counts as Deny\.$/,
		],
		[
			'one that doesn’t say',
			undefined,
			4 * MIN,
			/left to answer\. After that it counts as Deny\.$/,
		],
	])('mirrored from a desktop, %s says what happens after', (_kind, key, left, says) => {
		const action = { kind: 'permission.decide', via: 'relay', key, expiresAtMs: NOW + left };
		rtlRender(
			<TimeLeft row={row({ id: 21, createdAt: NOW - MIN, action: action as never })} now={NOW} />
		);
		expect(screen.getByText(says)).toBeTruthy();
	});

	it('names the seat that holds its terminal', async () => {
		mocks.seatsList.mockImplementation((p: string) =>
			Promise.resolve(
				p === 'p1'
					? [{ id: 's', name: 'lead', session: { kind: 'terminal', terminal_id: 't-1' } }]
					: []
			)
		);
		await open();
		await within(rowEl(11)).findByText('@lead');
	});

	it('asked in its terminal offers the terminal, never Allow', async () => {
		const user = await open();
		const r = within(rowEl(12));
		expect(r.queryByRole('button', { name: 'Allow once' })).toBeNull();
		await user.click(r.getByRole('button', { name: 'Answer in terminal' }));
		expect(mocks.addTab).toHaveBeenCalled();
		await waitFor(() => expect(screen.queryByTestId('needs-you-panel')).toBeNull());
	});

	it('from a conversation says how many hours it waits, and opens the conversation', async () => {
		resetConversationsForTests({ enabled: true });
		served[0] = {
			...GATED,
			action: {
				...GATED.action,
				via: 'session',
				sessionId: 's-1',
				expiresAtMs: NOW + 12 * 60 * MIN,
			} as never,
		};
		const user = await open();
		const r = within(rowEl(11));
		expect(r.getByText(LONG)).toBeTruthy();
		expect(r.getByText(/^About 12 hours left to answer\./)).toBeTruthy();
		await user.click(r.getByRole('button', { name: 'Open conversation' }));
		expect(mocks.addTab).toHaveBeenCalledWith(expect.anything(), {
			kind: 'conversation',
			sessionId: 's-1',
		});
		resetConversationsForTests();
	});

	it("that isn't this viewer's to answer says whose it is, and offers no answer", async () => {
		served = [{ ...GATED, can_decide: false, waiting_on: 'owner' }];
		mount();
		await waitFor(() => expect(button().textContent).toBe('1 needs you'));
		await userEvent.click(button());
		const r = within(await waitFor(() => rowEl(11)));
		expect(r.getByText('Waiting for the owner of this project to answer')).toBeTruthy();
		expect(r.queryByRole('button', { name: 'Allow once' })).toBeNull();
	});
});

describe('keys', () => {
	it('arrows move, A allows the focused row only, and focus goes on to the next', async () => {
		const user = await open();
		await waitFor(() => expect(document.activeElement).toBe(rowEl(12)));
		// A request only its terminal can answer: A does nothing.
		await user.keyboard('a');
		expect(mocks.permissionDecide).not.toHaveBeenCalled();
		await user.keyboard('{ArrowDown}');
		expect(document.activeElement).toBe(rowEl(11));
		await user.keyboard('a');
		await waitFor(() => expect(mocks.permissionDecide).toHaveBeenCalledTimes(1));
		expect(mocks.permissionDecide.mock.calls[0]).toEqual([11, 'allow_once']);
		await waitFor(() => expect(rowEl(11)).toBeNull());
		expect(document.activeElement).toBe(rowEl(13));
		expect(button().textContent).toBe('2 need you');
	});

	it('D denies', async () => {
		const user = await open();
		await user.keyboard('{ArrowDown}d');
		await waitFor(() => expect(mocks.permissionDecide).toHaveBeenCalledWith(11, 'deny'));
	});

	it('a row that leaves by itself does not hand its focus to the next one', async () => {
		const second = {
			...GATED,
			id: 14,
			createdAt: NOW,
			action: { ...(GATED.action as object), requestId: 'r-14' } as never,
		};
		served = [GATED, second, FAILED];
		const user = await open0();
		await waitFor(() => expect(document.activeElement).toBe(rowEl(11)));
		served = [second, FAILED];
		await refresh();
		await waitFor(() => expect(rowEl(11)).toBeNull());
		// The A meant for the row that left must not allow request 14.
		await user.keyboard('a');
		expect(mocks.permissionDecide).not.toHaveBeenCalled();
		await user.keyboard('{ArrowDown}');
		expect(document.activeElement).toBe(rowEl(14));
	});

	it('Escape closes and gives focus back to where it was', async () => {
		const user = userEvent.setup();
		mount();
		await waitFor(() => expect(button().textContent).toBe('3 need you'));
		screen.getByText('elsewhere').focus();
		act(() => void runCommand({ command: 'needs-you.open', source: 'key' }));
		await waitFor(() => expect(document.activeElement).toBe(rowEl(12)));
		await user.keyboard('{Escape}');
		await waitFor(() => expect(screen.queryByTestId('needs-you-panel')).toBeNull());
		await waitFor(() => expect(document.activeElement).toBe(screen.getByText('elsewhere')));
	});
});

async function open0() {
	const user = userEvent.setup();
	mount();
	await waitFor(() => expect(button().textContent).toBe('3 need you'));
	await user.click(button());
	return user;
}

describe('an answer that was refused', () => {
	it('keeps the row and says why, even once the list has dropped it', async () => {
		mocks.permissionDecide.mockImplementation(() => {
			served = [IN_TERMINAL, FAILED];
			return Promise.reject(new Error('conflict: Already answered, or it timed out'));
		});
		const user = await open();
		await user.click(within(rowEl(11)).getByRole('button', { name: 'Allow once' }));
		expect((await within(rowEl(11)).findByRole('alert')).textContent).toContain('Already answered');
		// The count is the host's list: the refused row is only being shown.
		await waitFor(() => expect(button().textContent).toBe('2 need you'));
		expect(within(rowEl(11)).queryByRole('button', { name: 'Allow once' })).toBeNull();
		await user.click(within(rowEl(11)).getByRole('button', { name: 'Close' }));
		expect(rowEl(11)).toBeNull();
	});
});

describe('a request to spend more', () => {
	const SPEND = row({
		id: 14,
		kind: 'system',
		title: '@nightly reached its $25 limit',
		body: '$25.10 spent in December.',
		action: { kind: 'spending.decide', requestId: 'sp-1', limitUsd: 25 } as never,
	});
	beforeEach(() => {
		served = [SPEND];
		mocks.spendingAnswer.mockImplementation(() => {
			served = [];
			return Promise.resolve();
		});
	});

	it('is answered with an amount, and leaves the list', async () => {
		const user = await open('1 needs you');
		expect(rowEl(14).textContent).toContain('@nightly reached its $25 limit');
		expect(within(rowEl(14)).queryByRole('button', { name: 'Allow once' })).toBeNull();
		const box = within(rowEl(14)).getByLabelText('More this month, in dollars');
		await user.clear(box);
		await user.type(box, '10');
		await user.click(within(rowEl(14)).getByRole('button', { name: 'Allow $10 more this month' }));
		expect(mocks.spendingAnswer).toHaveBeenCalledWith('sp-1', { kind: 'allow', extra_usd: 10 });
		expect(mocks.permissionDecide).not.toHaveBeenCalled();
		await waitFor(() => expect(rowEl(14)).toBeNull());
	});

	it('has no one-key answer', async () => {
		const user = await open('1 needs you');
		act(() => rowEl(14).focus());
		await user.keyboard('ad');
		expect(mocks.spendingAnswer).not.toHaveBeenCalled();
		expect(mocks.permissionDecide).not.toHaveBeenCalled();
	});

	it('leads to the page, and isn’t offered to someone who can’t answer', async () => {
		served = [{ ...SPEND, can_decide: false } as NotificationRow];
		const user = await open('1 needs you');
		expect(within(rowEl(14)).queryByRole('button', { name: /Allow|Keep it/ })).toBeNull();
		await user.click(within(rowEl(14)).getByRole('button', { name: 'See spending' }));
		expect(mocks.navigateFocused).toHaveBeenCalledWith('/settings/spending');
	});

	it('is listed when its kind is muted', async () => {
		const muted = row({ id: 15, kind: 'system', title: 'No network' });
		mocks.notificationsList.mockImplementation(
			async (o: { needsYou?: boolean; includeMuted?: boolean }) =>
				o.needsYou && o.includeMuted ? [SPEND, muted] : []
		);
		await open('1 needs you');
		expect(rowEl(14).textContent).toContain('@nightly reached its $25 limit');
		expect(rowEl(15)).toBeNull();
	});
});

describe('a request about GitHub', () => {
	const GITHUB = row({
		id: 16,
		kind: 'system',
		title: '@scout wants to merge pull request #212',
		body: 'In kola-studio/kola-web',
		action: { kind: 'service.decide', requestId: 'a1', requestKind: 'use' } as never,
	});
	beforeEach(() => {
		served = [GITHUB];
		mocks.serviceRequest.mockResolvedValue({
			id: 'a1',
			kind: 'use',
			state: 'waiting',
			agent_name: '@scout',
			repo: 'kola-studio/kola-web',
			method: 'PUT',
			path: '/repos/kola-studio/kola-web/pulls/212/merge',
			body: null,
			can_answer: true,
			can_always: false,
		});
		mocks.serviceAnswer.mockImplementation(() => {
			served = [];
			return Promise.resolve(null);
		});
	});
	const listed = async () => {
		const user = await open('1 needs you');
		const allow = await within(rowEl(16)).findByRole('button', { name: 'Allow once' });
		return { user, allow };
	};

	it('shows what would be sent, is answered there, and leaves the list', async () => {
		const { user, allow } = await listed();
		expect(rowEl(16).textContent).toContain('PUT /repos/kola-studio/kola-web/pulls/212/merge');
		await user.click(allow);
		expect(mocks.serviceAnswer).toHaveBeenCalledWith('a1', 'once');
		expect(mocks.permissionDecide).not.toHaveBeenCalled();
		await waitFor(() => expect(rowEl(16)).toBeNull());
	});

	it('has no one-key answer, and leads to the page', async () => {
		const { user } = await listed();
		act(() => rowEl(16).focus());
		await user.keyboard('ad');
		expect(mocks.serviceAnswer).not.toHaveBeenCalled();
		await user.click(within(rowEl(16)).getByRole('button', { name: 'Open GitHub' }));
		expect(mocks.navigateFocused).toHaveBeenCalledWith('/settings/access?service=github');
	});

	it('is listed when its kind is muted, and isn’t offered to someone who can’t answer', async () => {
		mocks.notificationsList.mockImplementation(
			async (o: { needsYou?: boolean; includeMuted?: boolean }) =>
				o.needsYou && o.includeMuted ? [{ ...GITHUB, can_decide: false }] : []
		);
		await open('1 needs you');
		expect(within(rowEl(16)).queryByRole('button', { name: /Allow|Deny/ })).toBeNull();
		expect(mocks.serviceRequest).not.toHaveBeenCalled();
	});
});

describe('the rest', () => {
	it('Dismiss takes a failure off the list; a request has no Dismiss', async () => {
		const user = await open();
		expect(within(rowEl(11)).queryByRole('button', { name: 'Dismiss' })).toBeNull();
		await user.click(within(rowEl(13)).getByRole('button', { name: 'Dismiss' }));
		await waitFor(() => expect(rowEl(13)).toBeNull());
		expect(button().textContent).toBe('2 need you');
	});

	it('filtering to a project keeps the full count and says what is hidden', async () => {
		const user = await open();
		await user.click(screen.getByTestId('needs-you-filter'));
		await user.click(await screen.findByRole('menuitemradio', { name: 'Label Ops' }));
		await waitFor(() => expect(document.querySelectorAll('[data-needs-you-row]')).toHaveLength(1));
		expect(button().textContent).toBe('3 need you');
		await user.click(screen.getByRole('button', { name: '2 more outside this project' }));
		expect(document.querySelectorAll('[data-needs-you-row]')).toHaveLength(3);
	});

	it('All activity keeps every notification one step away, and back', async () => {
		const user = await open();
		await user.click(screen.getByRole('button', { name: 'All activity' }));
		expect(await screen.findByRole('button', { name: 'Mark all read' })).toBeTruthy();
		await user.click(screen.getByRole('button', { name: 'Needs you' }));
		expect(rowEl(11)).toBeTruthy();
	});

	it('a tapped phone notification opens the panel', async () => {
		mount();
		await waitFor(() => expect(button().textContent).toBe('3 need you'));
		act(() => void window.dispatchEvent(new Event(OPEN_NOTIFICATIONS_EVENT)));
		expect(await screen.findByTestId('needs-you-panel')).toBeTruthy();
	});

	it('announces a new request once, and not what was already waiting', async () => {
		served = [FAILED];
		mount();
		await waitFor(() => expect(button().textContent).toBe('1 needs you'));
		const live = screen.getByTestId('needs-you-announcer');
		expect(live.textContent).toBe('');
		served = [FAILED, IN_TERMINAL];
		await refresh();
		await waitFor(() => expect(live.textContent).toBe('Claude is asking in its terminal'));
	});
});
