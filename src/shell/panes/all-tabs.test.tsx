// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionKey, useEditingStore } from '@/lib/editing/editing-store';
import { findLeaf, makeLeaf } from '@/lib/panes/pane-reducer';
import { usePaneStore } from '@/lib/panes/pane-store';
import type { LeafNode, PaneView } from '@/lib/panes/types';
import { useTerminalStore } from '@/terminal/session-store';
import { AllTabs, cutOff } from './all-tabs';

const store = () => usePaneStore.getState();
const terminal = (id: string, status: 'running' | 'exited') => ({
	id,
	title: id,
	spec: { cwd: '/w/web', cmd: ['bash'] },
	ptyId: null,
	status,
	exitCode: null,
	createdAt: 1,
	owner: { kind: 'sidepane' as const },
});
const view = (sessionId: string): PaneView => ({ kind: 'terminal', sessionId });
const tabsOf = (id: string) => findLeaf(store().root, id)?.tabs;

let here: LeafNode;
let there: LeafNode;
beforeEach(() => {
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		}
	);
	Element.prototype.scrollIntoView = vi.fn();
	useTerminalStore.setState({
		tabs: [terminal('live', 'running'), terminal('gone', 'exited'), terminal('over', 'exited')],
	});
	here = {
		...makeLeaf(view('live')),
		tabs: [view('live'), view('gone'), { kind: 'artifact', path: '/w/round.ts' }],
	};
	there = { ...makeLeaf(view('over')), tabs: [view('over'), { kind: 'route', path: '/todos' }] };
	store().hydrate({
		root: { type: 'split', direction: 'horizontal', children: [here, there], sizes: [50, 50] },
		focusedId: here.id,
		closedHistory: [],
		maximised: true,
	});
	useEditingStore.setState({ sessions: {} });
	useEditingStore.getState().upsert(sessionKey('/w/round.ts', here.id), {
		path: '/w/round.ts',
		paneId: here.id,
		mounted: false,
		dirty: true,
		stash: { draft: 'a', base: 'b', meta: { eol: '\n', bom: false } },
	});
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const show = (cut = 0) =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<AllTabs leaf={here} cut={cut} />
		</QueryClientProvider>
	);

describe('the list of all tabs', () => {
	it('says what is unsaved and what ended, here and in hidden panes', async () => {
		show();
		fireEvent.click(screen.getByRole('button', { name: 'All 5 tabs' }));
		const list = await screen.findByRole('dialog', { name: 'All tabs' });
		expect(within(list).getByText('In this pane, 3')).toBeTruthy();
		expect(within(list).getByText('In hidden panes, 2')).toBeTruthy();
		expect(within(list).getByRole('option', { name: /round\.ts/ }).textContent).toContain(
			'not saved'
		);
		expect(within(list).getAllByText('ended')).toHaveLength(2);
	});

	it('closes the ones that ended, in every pane listed, and no other', async () => {
		show();
		fireEvent.click(screen.getByRole('button', { name: 'All 5 tabs' }));
		fireEvent.click(await screen.findByRole('option', { name: /Close tabs that ended/ }));
		await waitFor(() => expect(tabsOf(there.id)).toEqual([{ kind: 'route', path: '/todos' }]));
		expect(tabsOf(here.id)).toEqual([view('live'), { kind: 'artifact', path: '/w/round.ts' }]);
	});

	it('is there only when the strip doesn’t show them all', () => {
		store().toggleMaximised();
		const { rerender } = show();
		expect(screen.queryByRole('button')).toBeNull();
		rerender(
			<QueryClientProvider client={new QueryClient()}>
				<AllTabs leaf={here} cut={2} />
			</QueryClientProvider>
		);
		expect(screen.getByRole('button', { name: '2 more' })).toBeTruthy();
	});
});

describe('how many tabs don’t fit', () => {
	it('counts them, never a lone tab, and not for the button’s own room', () => {
		expect(cutOff([150, 150, 150], 460, 0)).toBe(0);
		expect(cutOff([150, 150, 150], 320, 0)).toBe(1);
		// The button is up and takes 80: without it, all three would fit.
		expect(cutOff([150, 150, 150], 380, 80)).toBe(0);
		expect(cutOff([150, 150, 150], 280, 80)).toBe(2);
		expect(cutOff([150], 40, 0)).toBe(0);
	});
});
