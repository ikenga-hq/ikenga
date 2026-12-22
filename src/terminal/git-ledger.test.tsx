// The ledger lists the files the agent changed. It used to show Stage, Revert
// and "Commit Turn" buttons that never touched Git, listed searched folders as
// modified, and missed every edit (Claude Code sends `file_path`).

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HookEventPayload } from './tool-call-feed';

const h = vi.hoisted(() => ({
	backlog: [] as unknown[],
	emit: null as ((e: { payload: unknown }) => void) | null,
}));
vi.mock('@/lib/iyke/client', () => ({
	iykeFetch: vi.fn(async () => ({ ok: true, json: async () => h.backlog })),
}));
vi.mock('@/lib/transport', () => ({
	listen: vi.fn(async (_name: string, cb: (e: { payload: unknown }) => void) => {
		h.emit = cb;
		return () => {};
	}),
}));

import { editedPath, GitLedger } from './git-ledger';

function edit(over: Partial<HookEventPayload> = {}): HookEventPayload {
	return {
		ikenga_terminal_id: 't1',
		hook_event_name: 'PostToolUse',
		tool_name: 'Edit',
		tool_input: { file_path: '/p/a.ts' },
		...over,
	};
}

beforeEach(() => {
	h.backlog = [];
	h.emit = null;
});
afterEach(cleanup);

describe('editedPath', () => {
	it('reads the path Claude Code sends for each edit tool', () => {
		expect(editedPath(edit())).toBe('/p/a.ts');
		expect(editedPath(edit({ tool_name: 'Write' }))).toBe('/p/a.ts');
		expect(
			editedPath(edit({ tool_name: 'NotebookEdit', tool_input: { notebook_path: '/p/n.ipynb' } }))
		).toBe('/p/n.ipynb');
	});

	it('ignores tools that only read, and calls that have not finished', () => {
		expect(editedPath(edit({ tool_name: 'Read' }))).toBeNull();
		expect(editedPath(edit({ tool_name: 'Grep', tool_input: { path: '/p' } }))).toBeNull();
		expect(editedPath(edit({ hook_event_name: 'PreToolUse' }))).toBeNull();
	});
});

describe('GitLedger', () => {
	it('lists earlier and new edits of this terminal once each, with no Git buttons', async () => {
		h.backlog = [
			edit(),
			edit({ ikenga_terminal_id: 't2', tool_input: { file_path: '/p/other.ts' } }),
		];
		render(<GitLedger sessionId="t1" />);
		expect(await screen.findByText('/p/a.ts')).toBeTruthy();

		act(() => {
			h.emit?.({ payload: edit() });
			h.emit?.({ payload: edit({ tool_name: 'Write', tool_input: { file_path: '/p/b.ts' } }) });
		});
		expect(screen.getByText('Files changed (2)')).toBeTruthy();
		expect(screen.getByText('/p/b.ts')).toBeTruthy();
		expect(screen.queryByText('/p/other.ts')).toBeNull();
		expect(screen.queryAllByRole('button')).toHaveLength(0);
	});

	it('says so when nothing was edited', () => {
		render(<GitLedger sessionId="t1" />);
		expect(screen.getByText(/None so far/)).toBeTruthy();
	});
});
