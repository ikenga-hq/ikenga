// Companion component tests — C2 (collapsed strip), C3 (permission card UI
// + A/D keys + Undo), C4 (drag between the Companion's rail and the pane
// tree — WP-67: the session tabs are now seat-rail rows),
// C5 (no session → empty states with exactly one action), C7 (⌘2 /
// `ikenga:companion-focus` focuses the dispatch input), plus the dispatch
// bar's Enter / ⇧Enter / ⌥Enter routing.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Hoisted: `session-store.ts` installs its agent-hook listener at module load,
// so the mocked `listen` can run before this file's body initialises.
const { handlers } = vi.hoisted(() => ({
	handlers: {} as Record<string, (e: { payload: unknown }) => void>,
}));
vi.mock('@/lib/transport', async (orig) => ({
	...(await orig<typeof import('@/lib/transport')>()),
	listen: vi.fn((channel: string, handler: (e: { payload: unknown }) => void) => {
		handlers[channel] = handler;
		return Promise.resolve(() => {});
	}),
	isNotificationPermissionGranted: vi.fn(async () => true),
	requestNotificationPermission: vi.fn(async () => 'granted'),
	sendNotification: vi.fn(),
}));

// The hook gate takes decisions (a refused one is covered in
// companion-store.test.ts); every other iyke endpoint is unavailable here.
const iykeFetch = vi.fn(async (path?: unknown) => ({
	ok: path === '/iyke/hooks/decision',
	status: path === '/iyke/hooks/decision' ? 200 : 503,
	json: async () => ({}),
}));
vi.mock('@/lib/iyke/client', () => ({
	iykeFetch: (...a: unknown[]) => iykeFetch(...(a as [unknown])),
}));

// The host's routing (§5.1): unrouted unless a test says otherwise.
const accessStatus = vi.fn(async (): Promise<unknown> => null);
const accessRoutingGet = vi.fn(async (): Promise<unknown> => ({}));
vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	accessStatus: () => accessStatus(),
	accessRoutingGet: () => accessRoutingGet(),
}));

/** The host's list of what needs you. */
const notificationsList = vi.fn(async (): Promise<unknown[]> => []);
const alwaysOffer = vi.fn(async (_r: object): Promise<unknown> => ({ offer: null, why: null }));
const terminalSay = vi.fn(async () => ({ queued: false }));
const ptyForeground = vi.fn(async (): Promise<unknown> => null);
const chiRun = vi.fn(async () => ({ run_id: 'run-1', status: 'queued' }));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	terminalSay: (...a: unknown[]) => terminalSay(...(a as [])),
	ptyForeground: (...a: unknown[]) => ptyForeground(...(a as [])),
	chiRun: (...a: unknown[]) => chiRun(...(a as [])),
	chiResume: vi.fn(async () => ({ run_id: 'x', status: 'running' })),
	chiList: vi.fn(async () => []),
	detectAgents: vi.fn(async () => []),
	ptyTerminalList: vi.fn(async () => []),
	notificationsList: (...a: unknown[]) => notificationsList(...(a as [])),
	claudePermissionAlwaysOffer: (r: object) => alwaysOffer(r),
	settingsGet: vi.fn(async () => null),
	settingsSet: vi.fn(async () => {}),
}));

// pane-views pulls in every pane body (xterm, editors, emoji data) — the
// Companion only needs its tab labels.
vi.mock('@/shell/panes/pane-views', () => ({
	viewLabel: (v: { kind: string; sessionId?: string; path?: string }) =>
		v.kind === 'terminal' ? `terminal ${v.sessionId}` : (v.path ?? v.kind),
}));

import { useDragState } from '@/lib/panes/drag-state';
import { usePaneStore } from '@/lib/panes/pane-store';
import { beginPointerDrag } from '@/lib/panes/pointer-drag';
import { useShellStore } from '@/lib/shell/shell-store';
import { setHostDecideBlock } from '@/shell/notifications/actions';
import { PaneDropZones } from '@/shell/panes/drop-zones';
import { CostHud } from '@/terminal/cost-hud';
import { ToolCallFeed } from '@/terminal/tool-call-feed';
import { ChiSidebar } from '../chi-sidebar';
import { COMPANION_FOCUS_EVENT, Companion } from './companion';
import {
	__resetCompanionTimersForTests,
	PERMISSION_UNDO_MS,
	useCompanionStore,
} from './companion-store';
import { PermissionCard } from './permission-cards';

function wrap(ui: ReactNode) {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

/** jsdom has no PointerEvent; a MouseEvent carrying a pointerId is enough. */
function pointer(type: string, x: number, y: number): Event {
	const ev = new MouseEvent(type, {
		clientX: x,
		clientY: y,
		bubbles: true,
		cancelable: true,
		button: 0,
	});
	Object.defineProperty(ev, 'pointerId', { value: 1 });
	return ev;
}

let stack: Element[] = [];

beforeEach(() => {
	__resetCompanionTimersForTests();
	stack = [];
	document.elementsFromPoint = vi.fn(() => stack);
	useCompanionStore.setState({
		state: 'collapsed',
		tabs: [],
		activeIdx: 0,
		width: 372,
		panelScopeSessionId: null,
		railSelection: null,
		draft: '',
		focusPending: false,
		pickerPending: false,
		permissions: [],
		quietSince: null,
	});
	useShellStore.setState({
		companion: { activeTarget: { kind: 'new', engine_id: null } },
		defaultEngineId: 'claude-code',
		// Mark the Chi gloss as seen so LoreTerm renders plain text.
		onboarding: { ...useShellStore.getState().onboarding, loreGlossSeen: ['chi'] },
	});
	usePaneStore.setState({
		root: {
			type: 'leaf',
			id: 'L1',
			tabs: [{ kind: 'terminal', sessionId: 'term-a' }],
			activeTabIdx: 0,
		},
		focusedId: 'L1',
	});
	notificationsList.mockReset().mockResolvedValue([]);
	terminalSay.mockClear();
	chiRun.mockClear();
	iykeFetch.mockClear();
});

afterEach(async () => {
	cleanup();
	window.dispatchEvent(new Event('blur')); // release any pointer-drag latch
	useDragState.getState().end();
	__resetCompanionTimersForTests();
	vi.useRealTimers();
	// A completed drag swallows the next click until a 0 ms timer clears it
	// (`suppressNextClick`); let that timer run before the next test clicks.
	await new Promise((r) => setTimeout(r, 0));
});

describe('C2 — collapsed strip (§5.1)', () => {
	it('is one button whose accessible name carries the pending count and the key', async () => {
		notificationsList.mockResolvedValue([
			{
				id: 1,
				kind: 'permission',
				title: 'Bash',
				action: null,
				count: 1,
				createdAt: 1,
				updatedAt: 1,
			},
		]);
		wrap(<Companion />);
		await screen.findByText('Chi · 1 pending');
		const strip = screen.getByRole('complementary', { name: 'Chi companion' });
		const buttons = within(strip).getAllByRole('button');
		expect(buttons).toHaveLength(1);
		expect(buttons[0].getAttribute('aria-expanded')).toBe('false');
		expect(buttons[0].getAttribute('aria-label')).toMatch(
			/^Chi companion, collapsed, 1 permission pending\. Expand \((⌘J|Ctrl\+J)\)\.$/
		);
		expect(strip.querySelector('[data-attention="permission"]')).not.toBeNull();
		expect(strip.textContent).toContain('Chi · 1 pending');
	});

	it('with nothing pending the strip shows no attention glyph and a plain label', () => {
		wrap(<Companion />);
		const strip = screen.getByRole('complementary', { name: 'Chi companion' });
		expect(strip.querySelector('[data-attention]')).toBeNull();
		expect(strip.textContent).toBe('Chi');
	});

	it('clicking the strip expands the Companion and focuses the dispatch input', async () => {
		wrap(<Companion />);
		fireEvent.click(screen.getByRole('button', { name: /^Chi companion, collapsed/ }));
		const input = await screen.findByRole('textbox', { name: 'Dispatch an instruction' });
		await waitFor(() => expect(document.activeElement).toBe(input));
	});

	it('an incoming permission request auto-expands the Companion (hooks bus)', async () => {
		wrap(<Companion />);
		await waitFor(() => expect(handlers['hooks://event']).toBeDefined());
		act(() => {
			handlers['hooks://event']({
				payload: { hook_event_name: 'PermissionRequest', request_id: 'r7', tool_name: 'Write' },
			});
		});
		expect(useCompanionStore.getState().state).toBe('expanded');
		expect(await screen.findByRole('group', { name: 'Permission request: Write' })).toBeTruthy();
		// Focus is never stolen.
		expect(document.activeElement).toBe(document.body);
	});

	it('a request that is over with nothing decided is not shown as denied', async () => {
		wrap(<Companion />);
		await waitFor(() => expect(handlers['hooks://decision']).toBeDefined());
		act(() => {
			handlers['hooks://event']({
				payload: { hook_event_name: 'PermissionRequest', request_id: 'r8', tool_name: 'Write' },
			});
			handlers['hooks://decision']({ payload: { requestId: 'r8', decision: 'ended' } });
		});
		const card = useCompanionStore.getState().permissions.find((p) => p.id === 'r8');
		expect(card).toMatchObject({ status: 'resolved', decision: undefined });
		expect(await screen.findByText(/^No longer waiting here/)).toBeTruthy();
	});
});

describe('C7 — ⌘2 / ikenga:companion-focus', () => {
	it('expands the Companion and focuses the dispatch input', async () => {
		wrap(<Companion />);
		act(() => {
			window.dispatchEvent(new CustomEvent(COMPANION_FOCUS_EVENT));
		});
		const input = await screen.findByRole('textbox', { name: 'Dispatch an instruction' });
		await waitFor(() => expect(document.activeElement).toBe(input));
		expect(useCompanionStore.getState().state).toBe('expanded');
	});

	it('focuses the input when the Companion is already expanded too', async () => {
		useCompanionStore.setState({ state: 'expanded' });
		wrap(<Companion />);
		const input = screen.getByRole('textbox', { name: 'Dispatch an instruction' });
		expect(document.activeElement).not.toBe(input);
		act(() => {
			window.dispatchEvent(new CustomEvent(COMPANION_FOCUS_EVENT));
		});
		await waitFor(() => expect(document.activeElement).toBe(input));
	});
});

describe('dispatch bar', () => {
	it('Enter sends to the live terminal target and clears the input', async () => {
		const { useTerminalStore } = await import('@/terminal/session-store');
		useTerminalStore.setState({
			tabs: [
				{
					id: 'term-a',
					title: 'bash',
					spec: { cwd: '/', cmd: ['bash'] },
					ptyId: 'pty-a',
					status: 'running',
					exitCode: null,
					createdAt: 0,
					owner: { kind: 'sidepane' },
				},
			],
		});
		useShellStore.setState({
			companion: { activeTarget: { kind: 'session', session_id: 'term-a' } },
		});
		useCompanionStore.setState({ state: 'expanded' });
		wrap(<Companion />);
		const input = screen.getByRole('textbox', { name: 'Dispatch an instruction' });
		fireEvent.change(input, { target: { value: 'ls -la' } });
		fireEvent.keyDown(input, { key: 'Enter' });
		await waitFor(() => expect(terminalSay).toHaveBeenCalledTimes(1));
		expect(terminalSay).toHaveBeenCalledWith(
			'pty-a',
			expect.objectContaining({
				text: 'ls -la',
				context: expect.stringMatching(/^# ikenga · /),
				person: true,
			})
		);
		await waitFor(() => expect((input as HTMLInputElement).value).toBe(''));
		// ↑ recalls it.
		fireEvent.keyDown(input, { key: 'ArrowUp' });
		expect((input as HTMLInputElement).value).toBe('ls -la');
		useTerminalStore.setState({ tabs: [] });
	});

	it('says when it can’t tell whether the agent is asking something', async () => {
		const { useTerminalStore } = await import('@/terminal/session-store');
		const { CANT_TELL } = await import('@/terminal/agent-cli');
		const tab = {
			id: 'term-a',
			title: 'bash',
			spec: { cwd: '/', cmd: ['bash'] },
			ptyId: 'pty-a',
			status: 'running' as const,
			exitCode: null,
			createdAt: 0,
			owner: { kind: 'sidepane' as const },
		};
		useTerminalStore.setState({ tabs: [tab] });
		useShellStore.setState({
			companion: { activeTarget: { kind: 'session', session_id: 'term-a' } },
		});
		useCompanionStore.setState({ state: 'expanded' });
		ptyForeground.mockResolvedValue({ pid: 1, name: 'codex', args: [] });
		wrap(<Companion />);
		await waitFor(() => expect(ptyForeground).toHaveBeenCalled());
		expect(screen.queryByText(CANT_TELL)).toBeNull();
		cleanup();
		ptyForeground.mockResolvedValue({ pid: 1, name: 'agy', args: [] });
		wrap(<Companion />);
		expect(await screen.findByText(CANT_TELL)).toBeTruthy();
		ptyForeground.mockResolvedValue(null);
		useTerminalStore.setState({ tabs: [] });
	});

	it('keeps the text when it wasn’t taken, and what was typed meanwhile', async () => {
		const { useTerminalStore } = await import('@/terminal/session-store');
		useTerminalStore.setState({
			tabs: [
				{
					id: 'term-a',
					title: 'bash',
					spec: { cwd: '/', cmd: ['bash'] },
					ptyId: 'pty-a',
					status: 'running',
					exitCode: null,
					createdAt: 0,
					owner: { kind: 'sidepane' },
				},
			],
		});
		useShellStore.setState({
			companion: { activeTarget: { kind: 'session', session_id: 'term-a' } },
		});
		useCompanionStore.setState({ state: 'expanded' });
		wrap(<Companion />);
		const input = screen.getByRole('textbox', {
			name: 'Dispatch an instruction',
		}) as HTMLInputElement;
		terminalSay.mockRejectedValueOnce(new Error('unknown pty id'));
		fireEvent.change(input, { target: { value: 'ls' } });
		fireEvent.keyDown(input, { key: 'Enter' });
		expect(await screen.findByText(/unknown pty id/)).toBeTruthy();
		expect(input.value).toBe('ls');

		let taken = () => {};
		terminalSay.mockClear();
		terminalSay.mockImplementationOnce(
			() => new Promise((r) => (taken = () => r({ queued: false })))
		);
		fireEvent.keyDown(input, { key: 'Enter' });
		fireEvent.keyDown(input, { key: 'Enter' });
		fireEvent.change(input, { target: { value: 'ls and more' } });
		await act(async () => taken());
		expect(terminalSay).toHaveBeenCalledTimes(1);
		expect(input.value).toBe('ls and more');
		useTerminalStore.setState({ tabs: [] });
	});

	it('⇧Enter starts a new run and ⌥Enter a persistent one', async () => {
		useCompanionStore.setState({ state: 'expanded' });
		wrap(<Companion />);
		const input = screen.getByRole('textbox', { name: 'Dispatch an instruction' });
		fireEvent.change(input, { target: { value: 'one' } });
		fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
		await waitFor(() =>
			expect(chiRun).toHaveBeenCalledWith(
				expect.objectContaining({ persistent: false, engineId: 'claude-code' })
			)
		);
		await waitFor(() => expect((input as HTMLInputElement).value).toBe(''));
		fireEvent.change(input, { target: { value: 'two' } });
		fireEvent.keyDown(input, { key: 'Enter', altKey: true });
		await waitFor(() =>
			expect(chiRun).toHaveBeenLastCalledWith(expect.objectContaining({ persistent: true }))
		);
	});

	it('with no engine, ⌘2 lands on the target chip (the input is disabled)', async () => {
		useShellStore.setState({ defaultEngineId: null });
		wrap(<Companion />);
		act(() => {
			window.dispatchEvent(new CustomEvent(COMPANION_FOCUS_EVENT));
		});
		const chip = await screen.findByRole('button', { name: /^Dispatch target:/ });
		await waitFor(() => expect(document.activeElement).toBe(chip));
	});

	it('is disabled with the Ngwa reason when no engine resolves', () => {
		useShellStore.setState({ defaultEngineId: null });
		useCompanionStore.setState({ state: 'expanded' });
		wrap(<Companion />);
		const input = screen.getByRole('textbox', { name: 'Dispatch an instruction' });
		expect((input as HTMLInputElement).disabled).toBe(true);
		expect(input.getAttribute('title')).toBe('No engine installed — open Ngwa → Store');
	});

	it('"Hand to Chi" pre-fills and focuses the input without sending', async () => {
		const { handToChi } = await import('./companion-store');
		wrap(<Companion />);
		act(() => handToChi('Look at src/app.ts'));
		const input = await screen.findByRole('textbox', { name: 'Dispatch an instruction' });
		expect((input as HTMLInputElement).value).toBe('Look at src/app.ts');
		await waitFor(() => expect(document.activeElement).toBe(input));
		expect(chiRun).not.toHaveBeenCalled();
		expect(terminalSay).not.toHaveBeenCalled();
	});
});

describe('C3 — permission card (§5.6)', () => {
	it('A on the focused card allows; Undo inside 5 s restores it; nothing is posted', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		useCompanionStore
			.getState()
			.receivePermission({ id: 'r1', kind: 'permission', toolName: 'Bash' });
		wrap(<Companion />);
		const card = screen.getByRole('group', { name: 'Permission request: Bash' });
		act(() => card.focus());
		fireEvent.keyDown(card, { key: 'a' });
		expect(card.getAttribute('data-status')).toBe('undoable');
		expect(within(card).getByRole('status').textContent).toContain('Allowed once');

		fireEvent.click(within(card).getByRole('button', { name: 'Undo' }));
		expect(card.getAttribute('data-status')).toBe('pending');
		await act(async () => {
			await vi.advanceTimersByTimeAsync(PERMISSION_UNDO_MS * 2);
		});
		expect(iykeFetch).not.toHaveBeenCalledWith('/iyke/hooks/decision', expect.anything());
	});

	it('D denies; after 5 s the decision is posted and the card is resolved', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		useCompanionStore
			.getState()
			.receivePermission({ id: 'r2', kind: 'permission', toolName: 'Edit' });
		wrap(<Companion />);
		const card = screen.getByRole('group', { name: 'Permission request: Edit' });
		act(() => card.focus());
		fireEvent.keyDown(card, { key: 'd' });
		await act(async () => {
			await vi.advanceTimersByTimeAsync(PERMISSION_UNDO_MS);
		});
		expect(iykeFetch).toHaveBeenCalledWith(
			'/iyke/hooks/decision',
			expect.objectContaining({ body: JSON.stringify({ requestId: 'r2', decision: 'denied' }) })
		);
		expect(card.getAttribute('data-status')).toBe('resolved');
		expect(card.textContent).toContain('Denied');
	});

	it('the pointer path: Allow once button', () => {
		useCompanionStore
			.getState()
			.receivePermission({ id: 'r3', kind: 'permission', toolName: 'Read' });
		wrap(<Companion />);
		const card = screen.getByRole('group', { name: 'Permission request: Read' });
		fireEvent.click(within(card).getByRole('button', { name: 'Allow once' }));
		expect(card.getAttribute('data-status')).toBe('undoable');
		expect(within(card).getByRole('button', { name: 'Undo' })).toBeTruthy();
	});

	const comesIn = (over: object) =>
		act(async () => {
			handlers['hooks://event']({
				payload: {
					hook_event_name: 'PermissionRequest',
					request_id: 'r5',
					tool_name: 'Bash',
					tool_input: { command: 'bun run lint' },
					cwd: '/work/royalti-co/src',
					...over,
				},
			});
		});

	it('shows the exact rule and its file before Always can be pressed', async () => {
		alwaysOffer.mockResolvedValueOnce({
			why: null,
			offer: {
				rule: 'Bash(bun run lint)',
				covers: null,
				projectId: 'p1',
				project: 'royalti-co',
				path: '/work/royalti-co/.claude/settings.local.json',
				git: 'not_ignored',
			},
		});
		wrap(<Companion />);
		await waitFor(() => expect(handlers['hooks://event']).toBeDefined());
		await comesIn({});
		expect(alwaysOffer).toHaveBeenCalledWith({
			toolName: 'Bash',
			toolInput: { command: 'bun run lint' },
			cwd: '/work/royalti-co/src',
		});
		const card = await screen.findByRole('group', { name: 'Permission request: Bash' });
		const always = await within(card).findByRole('button', { name: 'Always for this project' });
		const note = document.getElementById(always.getAttribute('aria-describedby') ?? '');
		expect(note?.textContent).toContain('Bash(bun run lint)');
		expect(note?.textContent).toContain('/work/royalti-co/.claude/settings.local.json');
		expect(note?.textContent).toContain('Git doesn’t ignore this file');
	});

	it('offers only Allow once and Deny when no exact rule exists, and says why', async () => {
		alwaysOffer.mockResolvedValueOnce({ offer: null, why: 'It has several lines.' });
		wrap(<Companion />);
		await waitFor(() => expect(handlers['hooks://event']).toBeDefined());
		await comesIn({});
		const card = await screen.findByRole('group', { name: 'Permission request: Bash' });
		await waitFor(() => expect(card.textContent).toContain('It has several lines.'));
		expect(
			within(card)
				.getAllByRole('button')
				.map((b) => b.textContent)
		).toEqual(['Allow once', 'Deny']);
	});

	it('a request cut short offers no Always, whatever the rule would be', () => {
		useCompanionStore
			.getState()
			.receivePermission({ id: 'r6', kind: 'permission', toolName: 'Bash' });
		useCompanionStore.getState().setAlways('r6', {
			why: null,
			offer: {
				rule: 'Bash(x)',
				covers: null,
				projectId: 'p1',
				project: 'p',
				path: '/p/.claude/settings.local.json',
				git: 'ignored',
			},
		});
		const [entry] = useCompanionStore.getState().permissions;
		render(<PermissionCard card={entry} text="echo a…" clipped />);
		expect(screen.queryByRole('button', { name: 'Always for this project' })).toBeNull();
		expect(screen.getByText(/too long to show whole/)).toBeTruthy();
	});

	// Review WP78a-R1: routed to another device (§5.1), a card offers no
	// Allow / Always / Deny — the reason instead — and A does nothing.
	it('a routed-away ask shows where it is answered, with no decision buttons', async () => {
		accessStatus.mockResolvedValue({ store: 'ok', caps: ['files'] });
		accessRoutingGet.mockResolvedValue({ deviceName: 'Pixel 9' });
		useCompanionStore
			.getState()
			.receivePermission({ id: 'r4', kind: 'permission', toolName: 'Bash' });
		wrap(<Companion />);
		const card = screen.getByRole('group', { name: 'Permission request: Bash' });
		await waitFor(() =>
			expect(card.querySelector('[data-state="routed-away"]')?.textContent).toBe(
				'Answer on Pixel 9 (this device only)'
			)
		);
		expect(within(card).queryByRole('button', { name: 'Always for this project' })).toBeNull();
		expect(within(card).queryByRole('button', { name: 'Allow once' })).toBeNull();
		act(() => card.focus());
		fireEvent.keyDown(card, { key: 'a' });
		expect(card.getAttribute('data-status')).toBe('pending');
		accessStatus.mockResolvedValue(null);
		setHostDecideBlock(null);
	});
});

describe('C5 — no session selected', () => {
	it.each([
		['CostHud', () => <CostHud sessionId={null} />],
		['ToolCallFeed', () => <ToolCallFeed />],
	])('%s renders its empty state with exactly one action, no throw', (_name, make) => {
		const { container } = wrap(make());
		const buttons = within(container).getAllByRole('button');
		expect(buttons).toHaveLength(1);
		expect(buttons[0].textContent).toBe('Choose a session');
		expect(container.querySelector('input, textarea, select')).toBeNull();
	});

	it('inside the Companion, one action brings the session list into view', () => {
		useCompanionStore.setState({ state: 'expanded' });
		useShellStore.setState({ activeMode: 'project', sidebarCollapsed: true });
		wrap(<Companion />);
		fireEvent.click(screen.getByRole('button', { name: 'Choose a session' }));
		expect(useShellStore.getState().activeMode).toBe('chi');
		expect(useShellStore.getState().sidebarCollapsed).toBe(false);
	});
});

describe('target picker a11y (menu semantics)', () => {
	async function openPicker(withTerminal = false) {
		if (withTerminal) {
			const { useTerminalStore } = await import('@/terminal/session-store');
			useTerminalStore.setState({
				tabs: [
					{
						id: 'term-a',
						title: 'bash',
						spec: { cwd: '/', cmd: ['bash'] },
						ptyId: 'pty-a',
						status: 'running',
						exitCode: null,
						createdAt: 0,
						owner: { kind: 'sidepane' },
					},
				],
			});
		}
		useCompanionStore.setState({ state: 'expanded' });
		wrap(<Companion />);
		const chip = await screen.findByRole('button', { name: /^Dispatch target:/ });
		fireEvent.click(chip);
		return { chip, menu: await screen.findByRole('menu', { name: 'Dispatch targets' }) };
	}

	it('every option carries a menuitem role — none render as bare text', async () => {
		const { menu } = await openPicker(true);
		// Nothing inside the menu still exposes the implicit button role: every
		// one of them declares a menuitem role instead.
		expect(within(menu).queryAllByRole('button')).toHaveLength(0);
		const options = [
			...within(menu).getAllByRole('menuitemradio'),
			...within(menu).queryAllByRole('menuitem'),
		];
		expect(options.length).toBeGreaterThan(0);
		for (const o of options) expect(o.textContent?.trim()).toBeTruthy();
	});

	it('options are owned by the menu through role="group", not bare divs', async () => {
		const { menu } = await openPicker(true);
		const groups = within(menu).getAllByRole('group');
		expect(groups.length).toBeGreaterThan(0);
		// Every child of the menu is a group (ARIA menu required-children), and
		// every option is a direct child of one.
		for (const child of Array.from(menu.children)) {
			expect(child.getAttribute('role')).toBe('group');
		}
		for (const group of groups) {
			expect(group.getAttribute('aria-label')).toBeTruthy();
			const options = within(group).getAllByRole('menuitemradio');
			for (const o of options) expect(o.parentElement).toBe(group);
		}
	});

	it('the selected target is the checked radio', async () => {
		useShellStore.setState({
			companion: { activeTarget: { kind: 'new', engine_id: 'claude-code' } },
		});
		const { menu } = await openPicker();
		const checked = within(menu)
			.getAllByRole('menuitemradio')
			.filter((o) => o.getAttribute('aria-checked') === 'true');
		expect(checked).toHaveLength(1);
		expect(checked[0].textContent).toContain('claude-code');
	});

	it('ArrowDown on the chip opens the menu on the first option (APG menu button)', async () => {
		useCompanionStore.setState({ state: 'expanded' });
		wrap(<Companion />);
		const chip = await screen.findByRole('button', { name: /^Dispatch target:/ });
		fireEvent.keyDown(chip, { key: 'ArrowDown' });
		const menu = await screen.findByRole('menu', { name: 'Dispatch targets' });
		const options = within(menu).getAllByRole('menuitemradio');
		expect(options[0].getAttribute('tabindex')).toBe('0');
		await waitFor(() => expect(document.activeElement).toBe(options[0]));
	});

	it('ArrowUp on the chip opens the menu on the last option', async () => {
		useCompanionStore.setState({ state: 'expanded' });
		wrap(<Companion />);
		const chip = await screen.findByRole('button', { name: /^Dispatch target:/ });
		fireEvent.keyDown(chip, { key: 'ArrowUp' });
		const menu = await screen.findByRole('menu', { name: 'Dispatch targets' });
		const options = within(menu).getAllByRole('menuitemradio');
		await waitFor(() => expect(document.activeElement).toBe(options.at(-1)));
	});

	it('Home and End move the roving cursor to the ends', async () => {
		const { menu } = await openPicker(true);
		const options = within(menu).getAllByRole('menuitemradio');
		expect(options.length).toBeGreaterThan(1);
		fireEvent.keyDown(menu, { key: 'End' });
		await waitFor(() => expect(document.activeElement).toBe(options.at(-1)));
		fireEvent.keyDown(menu, { key: 'Home' });
		await waitFor(() => expect(document.activeElement).toBe(options[0]));
	});
});

describe('C12 — one input, no PermissionInbox (ADR-021 / spec §5.4, §5.6)', () => {
	it('the expanded Companion, with live sessions and a pending request, has exactly one text input', async () => {
		const { useTerminalStore } = await import('@/terminal/session-store');
		useTerminalStore.setState({
			tabs: [
				{
					id: 'term-a',
					title: 'claude',
					spec: { cwd: '/work', cmd: ['claude'] },
					ptyId: 'pty-a',
					status: 'running',
					exitCode: null,
					createdAt: 0,
					owner: { kind: 'sidepane' },
				},
			],
		});
		useCompanionStore
			.getState()
			.receivePermission({ id: 'r9', kind: 'permission', toolName: 'Bash' });
		useCompanionStore.setState({ state: 'expanded' });
		try {
			const { container } = wrap(<Companion />);
			act(() =>
				useCompanionStore.getState().selectRail({ kind: 'session', session_id: 'term-a' }, 'term-a')
			);
			// The runs live under Details, closed until asked for.
			expect(screen.queryByText(/Mission Control/)).toBeNull();
			fireEvent.click(screen.getByRole('button', { name: 'Details' }));
			// MissionControl rendered its session grid (not its empty state)…
			expect(screen.getByText(/Mission Control \(1 sessions active\)/)).toBeTruthy();
			// …without its own dispatcher: the dispatch bar is the one input.
			expect(screen.getAllByRole('textbox')).toHaveLength(1);
			expect(container.querySelectorAll('input, textarea, select, [contenteditable]')).toHaveLength(
				1
			);
			expect(screen.queryByPlaceholderText(/Dispatch prompt across sessions/)).toBeNull();
			// …and without its sample model / cost figures.
			expect(screen.queryByText('Claude 3.5 Sonnet')).toBeNull();
			expect(screen.queryByText('$0.024')).toBeNull();
			// Permissions: the §5.6 card, never the scoped PermissionInbox HUD.
			expect(screen.getByRole('group', { name: 'Permission request: Bash' })).toBeTruthy();
			expect(screen.queryByText(/Permission Inbox/)).toBeNull();
		} finally {
			useTerminalStore.setState({ tabs: [] });
		}
	});
});

describe('C4 — drag between the Companion rail and the pane tree', () => {
	it('drags a parked session row out of the Companion into a pane', () => {
		useCompanionStore.setState({
			state: 'expanded',
			tabs: [{ kind: 'terminal', sessionId: 'term-z' }],
		});
		usePaneStore.setState({
			root: { type: 'leaf', id: 'L1', tabs: [{ kind: 'route', path: '/' }], activeTabIdx: 0 },
			focusedId: 'L1',
		});
		wrap(
			<div>
				<div style={{ position: 'relative' }}>
					<PaneDropZones paneId="L1" />
				</div>
				<ChiSidebar />
				<Companion />
			</div>
		);
		// A terminal parked by a pane drop is a row of the session list.
		const tab = document.querySelector('[role="option"][data-session="term-z"]') as HTMLElement;
		expect(tab).not.toBeNull();
		const zone = screen.getByTestId('drop-zone-L1');
		// jsdom lays nothing out; give the pane a box so (40, 40) is its centre
		// zone (move-as-tab), not an edge (split).
		zone.getBoundingClientRect = () =>
			({ left: 0, top: 0, width: 80, height: 80, right: 80, bottom: 80, x: 0, y: 0 }) as DOMRect;

		act(() => {
			tab.dispatchEvent(pointer('pointerdown', 10, 10));
		});
		stack = [zone];
		act(() => {
			window.dispatchEvent(pointer('pointermove', 40, 40));
		});
		expect(useDragState.getState()).toMatchObject({ active: true, source: 'dock', srcTabIdx: 0 });
		act(() => {
			window.dispatchEvent(pointer('pointerup', 40, 40));
		});

		const leaf = usePaneStore.getState().root;
		expect(leaf.type === 'leaf' && leaf.tabs).toEqual([
			{ kind: 'route', path: '/' },
			{ kind: 'terminal', sessionId: 'term-z' },
		]);
		expect(useCompanionStore.getState().tabs).toEqual([]);
		expect(useDragState.getState().active).toBe(false);
	});

	it('drops a pane terminal tab onto the collapsed strip: a rail row, pane keeps it', () => {
		wrap(<Companion />);
		const strip = screen.getByRole('complementary', { name: 'Chi companion' });
		const source = document.createElement('div');
		document.body.appendChild(source);
		beginPointerDrag(
			{ button: 0, clientX: 5, clientY: 5, pointerId: 1, currentTarget: source },
			{
				label: 'bash',
				onStart: () => useDragState.getState().startPane('L1', 0),
				onEnd: () => useDragState.getState().end(),
			}
		);
		stack = [strip];
		act(() => {
			window.dispatchEvent(pointer('pointermove', 30, 30));
			window.dispatchEvent(pointer('pointerup', 30, 30));
		});
		const s = useCompanionStore.getState();
		expect(s.tabs).toEqual([{ kind: 'terminal', sessionId: 'term-a' }]);
		expect(s.state).toBe('expanded');
		expect(s.panelScopeSessionId).toBe('term-a');
		const leaf = usePaneStore.getState().root;
		expect(leaf.type === 'leaf' && leaf.tabs).toEqual([{ kind: 'terminal', sessionId: 'term-a' }]);
	});

	it('does not accept a non-terminal pane tab (only sessions live here)', () => {
		usePaneStore.setState({
			root: { type: 'leaf', id: 'L1', tabs: [{ kind: 'route', path: '/files' }], activeTabIdx: 0 },
			focusedId: 'L1',
		});
		wrap(<Companion />);
		const strip = screen.getByRole('complementary', { name: 'Chi companion' });
		const source = document.createElement('div');
		document.body.appendChild(source);
		beginPointerDrag(
			{ button: 0, clientX: 5, clientY: 5, pointerId: 1, currentTarget: source },
			{
				label: 'files',
				onStart: () => useDragState.getState().startPane('L1', 0),
				onEnd: () => useDragState.getState().end(),
			}
		);
		stack = [strip];
		act(() => {
			window.dispatchEvent(pointer('pointermove', 30, 30));
			window.dispatchEvent(pointer('pointerup', 30, 30));
		});
		expect(useCompanionStore.getState().tabs).toEqual([]);
	});

	it('"Move to pane" in the row menu is the single-pointer alternative (WCAG 2.5.7)', () => {
		useCompanionStore.setState({
			state: 'expanded',
			tabs: [{ kind: 'terminal', sessionId: 'term-q' }],
		});
		usePaneStore.setState({
			root: { type: 'leaf', id: 'L1', tabs: [{ kind: 'route', path: '/' }], activeTabIdx: 0 },
			focusedId: 'L1',
		});
		wrap(
			<>
				<ChiSidebar />
				<Companion />
			</>
		);
		fireEvent.contextMenu(
			document.querySelector('[role="option"][data-session="term-q"]') as HTMLElement
		);
		fireEvent.click(screen.getByRole('menuitem', { name: 'Move to pane' }));
		const leaf = usePaneStore.getState().root;
		expect(leaf.type === 'leaf' && leaf.tabs.at(-1)).toEqual({
			kind: 'terminal',
			sessionId: 'term-q',
		});
		expect(useCompanionStore.getState().tabs).toEqual([]);
	});
});

describe('target picker: engine detection failed', () => {
	it('shows a check-failed state with the reason, not "No engine installed"', async () => {
		useShellStore.setState({ defaultEngineId: null });
		const tauri = await import('@/lib/tauri-cmd');
		vi.mocked(tauri.detectAgents).mockRejectedValueOnce(new Error('wsl.exe did not answer'));
		useCompanionStore.setState({ state: 'expanded' });
		wrap(<Companion />);
		fireEvent.click(await screen.findByRole('button', { name: /^Dispatch target:/ }));
		expect(await screen.findByText("Couldn't check installed engines")).toBeTruthy();
		expect(screen.getByText('wsl.exe did not answer')).toBeTruthy();
		expect(screen.queryByText('No engine installed')).toBeNull();
	});
});
