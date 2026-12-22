import { beforeEach, describe, expect, it } from 'vitest';
import { columnsOf } from '@/shell/panes/pane-tree';
import { getLeafIdsInOrder, makeLeaf } from './pane-reducer';
import { isMaximised, usePaneStore } from './pane-store';

const store = () => usePaneStore.getState();
const shown = () => (isMaximised(store()) ? store().focusedId : 'all');
const ids = () => getLeafIdsInOrder(store().root);

beforeEach(() => {
	const root = makeLeaf({ kind: 'route', path: '/' });
	store().hydrate({ root, focusedId: root.id, closedHistory: [] });
	store().setNarrow(false);
	store().splitFocused('horizontal');
	store().splitFocused('vertical');
});

describe('maximising a pane', () => {
	it('shows one, then all again, and moves nothing', () => {
		const { root } = store();
		store().toggleMaximised();
		expect(shown()).toBe(ids()[2]);
		store().toggleMaximised();
		expect(shown()).toBe('all');
		expect(store().root).toBe(root);
	});

	it('follows the focus, and takes the pane it is asked for', () => {
		store().toggleMaximised(ids()[0]);
		expect(shown()).toBe(ids()[0]);
		store().focusByIndex(1);
		expect(shown()).toBe(ids()[1]);
		// Something opened that is already in another pane shows that pane.
		store().addTab(ids()[2] ?? '', { kind: 'artifact', path: '/w/a.md' });
		store().addTab(ids()[1] ?? '', { kind: 'artifact', path: '/w/a.md' });
		expect(shown()).toBe(ids()[2]);
	});

	it('shows all panes once there is a new one to see', () => {
		store().toggleMaximised();
		store().splitFocused('horizontal');
		expect(shown()).toBe('all');
		store().toggleMaximised();
		store().addTab(store().focusedId, { kind: 'artifact', path: '/w/a.md' });
		store().addTab(store().focusedId, { kind: 'artifact', path: '/w/b.md' });
		store().moveTab(store().focusedId, 0, store().focusedId, 'right');
		expect(shown()).toBe('all');
	});

	it('goes on after its pane closes, until one is left', () => {
		store().toggleMaximised();
		store().closeFocusedPane();
		expect(shown()).toBe(store().focusedId);
		store().closeFocusedPane();
		expect(shown()).toBe('all');
		store().toggleMaximised();
		expect(store().maximised).toBe(true);
	});

	it('comes back after a restart', () => {
		const { root, focusedId } = store();
		store().hydrate({ root, focusedId, closedHistory: [], maximised: true });
		expect(shown()).toBe(focusedId);
		store().hydrate({ root, focusedId, closedHistory: [] });
		expect(shown()).toBe('all');
	});
});

describe('a narrow window', () => {
	it('shows one pane, and all of them again when there is room', () => {
		store().setNarrow(true);
		expect(shown()).toBe(store().focusedId);
		store().setNarrow(false);
		expect(shown()).toBe('all');
		expect(store().maximised).toBe(false);
	});

	it('shows all when asked, until the next time it gets narrow', () => {
		store().setNarrow(true);
		store().toggleMaximised();
		expect(shown()).toBe('all');
		store().toggleMaximised();
		expect(shown()).toBe(store().focusedId);
		store().toggleMaximised();
		store().setNarrow(false);
		store().setNarrow(true);
		expect(shown()).toBe(store().focusedId);
	});

	it('keeps a pane maximised by hand when the window grows', () => {
		store().toggleMaximised();
		store().setNarrow(true);
		store().setNarrow(false);
		expect(shown()).toBe(store().focusedId);
	});

	it('counts the panes that stand side by side', () => {
		expect(columnsOf(store().root)).toBe(2);
		store().splitPane(ids()[1] ?? '', 'horizontal');
		expect(columnsOf(store().root)).toBe(3);
	});
});
