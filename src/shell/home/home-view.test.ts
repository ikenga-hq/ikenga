// Who gets the new Home, and who keeps the canvas they arranged.

import { beforeEach, describe, expect, it } from 'vitest';
import { __reloadHomeViewForTests, LS_LAYOUT, savedLayout, useHomeView } from './home-view';

const FIRST_DEFAULT = [
	{ id: 'greeting', kind: 'greeting', x: 20, y: 30, w: 560, h: 320 },
	{ id: 'sessions', kind: 'sessions', x: 20, y: 380, w: 440, h: 260, patina: 'warm' },
	{ id: 'finance', kind: 'finance', x: 20, y: 660, w: 440, h: 200 },
	{ id: 'quick', kind: 'quick', x: 620, y: 30, w: 400, h: 240 },
	{ id: 'pad', kind: 'pad', x: 1060, y: 30, w: 320, h: 240 },
	{ id: 'tasks', kind: 'tasks', x: 620, y: 300, w: 360, h: 240 },
	{ id: 'inbox', kind: 'inbox', x: 1020, y: 300, w: 360, h: 240 },
	{ id: 'boards', kind: 'boards', x: 620, y: 570, w: 360, h: 200 },
];
const CURRENT_DEFAULT = FIRST_DEFAULT.filter((w) => w.id !== 'sessions').map((w) =>
	w.id === 'finance' ? { ...w, y: 380, h: 260 } : w
);
const save = (layout: unknown) => localStorage.setItem(LS_LAYOUT, JSON.stringify(layout));
const fresh = () => {
	__reloadHomeViewForTests();
	return useHomeView.getState().view;
};

beforeEach(() => localStorage.clear());

describe('which Home', () => {
	it('is the new one for someone new, or who only ever looked at the canvas', () => {
		expect(fresh()).toBe('today');
		// The old canvas saved its layout on every visit, untouched or not.
		for (const layout of [FIRST_DEFAULT, CURRENT_DEFAULT]) {
			save(layout);
			expect(fresh()).toBe('today');
			expect(savedLayout()).toBeNull();
		}
	});

	it('stays the canvas for someone who moved, resized or removed a widget', () => {
		for (const layout of [
			CURRENT_DEFAULT.map((w) => (w.id === 'pad' ? { ...w, x: 1072 } : w)),
			CURRENT_DEFAULT.map((w) => (w.id === 'pad' ? { ...w, h: 252 } : w)),
			CURRENT_DEFAULT.slice(1),
		]) {
			save(layout);
			expect(fresh()).toBe('widgets');
			expect(savedLayout()).toEqual(layout);
		}
	});

	it('follows the choice once one is made, and never touches the layout', () => {
		const mine = CURRENT_DEFAULT.slice(1);
		save(mine);
		fresh();
		useHomeView.getState().choose('today');
		expect(fresh()).toBe('today');
		expect(JSON.parse(localStorage.getItem(LS_LAYOUT)!)).toEqual(mine);
	});

	it('arranging widgets while visiting does not change Home', () => {
		fresh();
		useHomeView.getState().visitWidgets();
		save(CURRENT_DEFAULT.slice(1));
		expect(fresh()).toBe('today');
	});

	it('survives an unreadable saved layout', () => {
		localStorage.setItem(LS_LAYOUT, '{nope');
		expect(fresh()).toBe('today');
	});
});
