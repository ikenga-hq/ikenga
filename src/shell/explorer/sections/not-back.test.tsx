import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render as draw, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	asked: [] as string[],
	ends: [] as (() => void)[],
}));
vi.mock('@/terminal/session-store', async (o) => ({
	...(await o<object>()),
	bringBack: (id: string) => {
		h.asked.push(id);
		return new Promise<void>((r) => h.ends.push(r));
	},
}));

import { type TerminalTab, useTerminalStore } from '@/terminal/session-store';
import { CLAUDE_ASKS_KEY } from '@/terminal/claude-asks';
import { NotBack } from './not-back';

const away = (id: string, over: Partial<TerminalTab> = {}) =>
	({
		id,
		title: id,
		spec: { cwd: '/w', cmd: ['claude'], wrap: { engine: 'claude' } },
		status: 'exited',
		waits: true,
		createdAt: 1,
		...over,
	}) as TerminalTab;

afterEach(cleanup);

/** With the setting as it is, or not known. */
const render = (ui: React.ReactElement, asks: boolean | null = false) => {
	const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
	if (asks !== null) client.setQueryData(CLAUDE_ASKS_KEY, asks);
	return draw(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
};

it('brings them back one after the other, and leaves one without a folder alone', async () => {
	useTerminalStore.setState({ settled: true });
	const tabs = [
		away('one'),
		away('lost', { waits: undefined, status: 'error', startError: { why: '', folder: 'missing' } }),
		away('two'),
	];
	render(<NotBack tabs={tabs} nameOf={(t) => `@${t.id}`} />);
	await userEvent.click(screen.getByRole('button', { name: 'Bring them back' }));
	expect(h.asked).toEqual(['one']);
	expect(screen.getByRole('status').textContent).toBe('Starting @one, 1 of 2…');
	await act(async () => h.ends[0]?.());
	expect(h.asked).toEqual(['one', 'two']);
	expect(screen.getByRole('status').textContent).toBe('Starting @two, 2 of 2…');
	await act(async () => h.ends[1]?.());
	expect(h.asked).toEqual(['one', 'two']);
});

it('says which of them work without asking', () => {
	useTerminalStore.setState({ settled: true });
	const codex = { spec: { cwd: '/w', cmd: ['codex'], wrap: { engine: 'codex' } } } as never;
	const said = (tabs: TerminalTab[], asks: boolean | null = false) => {
		const ui = <NotBack tabs={tabs} nameOf={(t) => `@${t.id}`} />;
		const { container, unmount } = render(ui, asks);
		const text = container.textContent;
		unmount();
		return text;
	};
	expect(said([away('a')])).toContain('It works without asking.');
	expect(said([away('a'), away('b')])).toContain('They work without asking.');
	expect(said([away('a'), away('c', codex)])).toContain('@a works without asking.');
	expect(said([away('c', codex)])).not.toContain('without asking');
	// As they would start now, whatever they did before; and not known, not said.
	const did = { spec: { cwd: '/w', cmd: [], wrap: { engine: 'claude', asks: true } } } as never;
	expect(said([away('a', did)])).toContain('It works without asking.');
	expect(said([away('a')], true)).not.toContain('without asking');
	expect(said([away('a')], null)).not.toContain('without asking');
});
