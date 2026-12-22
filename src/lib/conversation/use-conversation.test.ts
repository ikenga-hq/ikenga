import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cmd = vi.hoisted(() => ({
	claudeReadJsonl: vi.fn(),
	chiStatus: vi.fn(),
	chiList: vi.fn(),
}));
vi.mock('@/lib/tauri-cmd', () => cmd);

import { type ConversationSource, readConversation, useConversation } from './use-conversation';

const say = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: 'text', delta: `m${i}` }));
const RUN: ConversationSource = { kind: 'run', runId: 'r1' };
const CLAUDE: ConversationSource = { kind: 'claude', sessionId: 's1' };

beforeEach(() => {
	for (const f of Object.values(cmd)) f.mockReset();
	cmd.chiStatus.mockResolvedValue({ run_id: 'r1', status: 'done', output: 'out' });
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe('readConversation', () => {
	it("reads a Claude run's transcript, with its steps", async () => {
		cmd.chiList.mockResolvedValue([
			{ run_id: 'r1', engine_id: 'claude-code', external_id: 's1', brief: 'p' },
		]);
		cmd.claudeReadJsonl.mockResolvedValue(say(1));
		const c = await readConversation(RUN, 50);
		expect(cmd.claudeReadJsonl).toHaveBeenCalledWith('s1', 50);
		expect(c.textOnly).toBe(false);
	});

	it('falls back to text output: another engine, or an unreadable transcript', async () => {
		cmd.chiList.mockResolvedValue([{ run_id: 'r1', engine_id: 'codex', brief: 'p' }]);
		expect(await readConversation(RUN, 50)).toMatchObject({ textOnly: true });
		expect(cmd.claudeReadJsonl).not.toHaveBeenCalled();

		cmd.chiList.mockResolvedValue([
			{ run_id: 'r1', engine_id: 'claude-code', external_id: 's1', brief: 'p' },
		]);
		cmd.claudeReadJsonl.mockRejectedValue(new Error('gone'));
		const c = await readConversation(RUN, 50);
		expect(c.textOnly).toBe(true);
		expect(c.items.map((i) => i.kind)).toEqual(['user', 'assistant']);
	});
});

describe('useConversation', () => {
	it('asks for more when earlier turns exist', async () => {
		cmd.claudeReadJsonl.mockImplementation(async (_s: string, tail: number) =>
			say(Math.min(tail, 300))
		);
		const { result } = renderHook(() => useConversation(CLAUDE, false));
		await waitFor(() => expect(result.current.hasEarlier).toBe(true));
		act(() => result.current.showEarlier());
		await waitFor(() => expect(result.current.items).toHaveLength(300));
		expect(result.current.hasEarlier).toBe(false);
	});

	it('polls a live run and stops when it ends', async () => {
		vi.useFakeTimers();
		cmd.chiList.mockResolvedValue([{ run_id: 'r1', engine_id: 'codex', brief: 'p' }]);
		cmd.chiStatus.mockResolvedValueOnce({ run_id: 'r1', status: 'running' });
		renderHook(() => useConversation(RUN, false));
		await act(() => vi.advanceTimersByTimeAsync(4100));
		expect(cmd.chiStatus).toHaveBeenCalledTimes(2);
		await act(() => vi.advanceTimersByTimeAsync(20000));
		expect(cmd.chiStatus).toHaveBeenCalledTimes(2);
	});

	it('keeps what is on screen when a read fails', async () => {
		vi.useFakeTimers();
		cmd.claudeReadJsonl.mockResolvedValueOnce(say(2)).mockRejectedValue(new Error('offline'));
		const { result } = renderHook(() => useConversation(CLAUDE, true));
		await act(() => vi.advanceTimersByTimeAsync(4100));
		expect(result.current.items).toHaveLength(2);
		expect(result.current.error).toBe('offline');
	});
});
