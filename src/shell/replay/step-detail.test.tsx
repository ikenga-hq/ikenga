import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { ReplayDetail } from '@/lib/tauri-cmd';

const m = vi.hoisted(() => ({ step: vi.fn() }));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	sessionReplayStep: m.step,
}));

import { recordOf } from './source';
import { StepDetail } from './step-detail';

afterEach(cleanup);

it('shows every change that was asked for, though all of them begin at line 1', async () => {
	const none = { text: '', from: 0, all: 0 };
	const hunk = (n: number) => ({ oldStart: 1, newStart: 1, lines: [`-old ${n}`, `+new ${n}`] });
	const detail: ReplayDetail = {
		text: none,
		input: none,
		output: none,
		errors: none,
		firstLine: null,
		files: [{ path: '/w/a.ts', hunks: [1, 2, 3].map(hunk), clipped: false }],
		moreFiles: 0,
		pictures: 0,
	};
	m.step.mockResolvedValue(detail);
	const said = vi.spyOn(console, 'error').mockImplementation(() => {});
	render(
		<QueryClientProvider client={new QueryClient()}>
			<StepDetail
				source={recordOf('s')}
				engine="Claude"
				step={{
					key: '0:0',
					raw: {
						kind: 'tool',
						id: 't',
						name: 'MultiEdit',
						act: 'edit',
						target: '/w/a.ts',
						note: '',
						off: 0,
						part: 0,
						at: null,
					},
					reads: null,
				}}
				cwd="/w"
				live={false}
				onAgent={() => {}}
				files={{ roots: [], open: () => {}, later: () => 0 }}
				onBack={() => {}}
			/>
		</QueryClientProvider>
	);
	for (const n of [1, 2, 3]) expect(await screen.findByText(`new ${n}`)).toBeTruthy();
	expect(screen.getByRole('region', { name: 'Change 3 of 3 in a.ts' })).toBeTruthy();
	// React says so when two have the same key.
	expect(said).not.toHaveBeenCalled();
	said.mockRestore();
});
