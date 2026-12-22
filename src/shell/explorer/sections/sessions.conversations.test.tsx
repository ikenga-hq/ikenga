import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cmd = vi.hoisted(() => ({
	settingsReadFile: vi.fn(),
	sessionList: vi.fn(async (): Promise<unknown[]> => []),
}));
vi.mock('@/lib/tauri-cmd', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/tauri-cmd')>()),
	...cmd,
}));

import { usePaneStore } from '@/lib/panes/pane-store';
import { useShellStore } from '@/lib/shell/shell-store';
import type { SessionRow } from '@/lib/transport/chat-client';
import { resetConversationsForTests } from '@/shell/conversations/store';
import { SessionsNewButton, SessionsSection } from './sessions';

const row = (id: string, over: Partial<SessionRow>) =>
	({
		id,
		engine_id: 'claude-code',
		project_id: 'shop',
		cwd: '/w',
		state: 'idle',
		...over,
	}) as SessionRow;
const ctx = { projectId: 'shop' };

beforeEach(() => {
	useShellStore.setState({
		projects: [
			{ id: 'shop', root_path: '/w/shop' },
			{ id: 'docs', root_path: '/w/docs' },
		] as never,
	});
	const rows = [
		row('a', { title: 'Tidy up' }),
		row('b', { title: 'Fix login', state: 'needs_you' }),
		row('c', { title: 'Elsewhere', project_id: 'docs' }),
	];
	cmd.sessionList.mockResolvedValue(rows);
	cmd.settingsReadFile.mockResolvedValue({ effective: { workspace: { conversations: true } } });
	resetConversationsForTests({ enabled: true, rows, loaded: true });
});
afterEach(() => {
	cleanup();
	resetConversationsForTests();
});

describe('Sessions with conversations on', () => {
	it('lists this project’s, what waits first, each with its state in words', async () => {
		render(<SessionsSection {...ctx} />);
		const [first, second, ...rest] = screen.getAllByRole('button').map((b) => b.textContent);
		expect(first).toMatch(/Fix login.*needs you/);
		expect(second).toMatch(/Tidy up.*ready/);
		expect(rest).toEqual([]);
		await userEvent.click(screen.getByText('Fix login'));
		expect(usePaneStore.getState().focusedView()).toEqual({
			kind: 'conversation',
			sessionId: 'b',
		});
	});

	it('lists one that is in no project under its own heading, wherever you are', () => {
		const rows = [
			row('c', { title: 'Elsewhere', project_id: 'docs' }),
			row('d', { title: 'Homeless', project_id: null, cwd: '/home/ada' }),
		];
		cmd.sessionList.mockResolvedValue(rows);
		resetConversationsForTests({ enabled: true, rows, loaded: true });
		render(<SessionsSection {...ctx} />);
		const group = screen.getByRole('region', { name: 'Not in a project' });
		expect(group.textContent).toContain('Homeless');
		expect(screen.queryByText('Elsewhere')).toBeNull();
	});

	it('shows none of it while they are off', () => {
		cmd.settingsReadFile.mockResolvedValue({ effective: { workspace: {} } });
		resetConversationsForTests({ rows: [row('a', { title: 'Tidy up' })] });
		render(
			<>
				<SessionsNewButton {...ctx} />
				<SessionsSection {...ctx} />
			</>
		);
		expect(screen.queryByText('New')).toBeNull();
		expect(screen.queryByText('Tidy up')).toBeNull();
		expect(screen.getByText(/A session is a terminal with an engine in it/)).toBeTruthy();
	});
});
