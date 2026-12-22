// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { type ReadingPlace, WindowList } from './window-list';

let laidOut: () => void = () => {};
beforeEach(() => {
	vi.stubGlobal(
		'ResizeObserver',
		class {
			constructor(run: () => void) {
				laidOut = run;
			}
			observe() {}
			disconnect() {}
		}
	);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

/** A list at its end, 1000 px long in a window of 500 px. */
function atTheEnd() {
	const onPlace = vi.fn();
	const list = render(
		<WindowList
			rows={[{ key: 'a', kind: 'text', guess: 40 }]}
			render={() => 'text'}
			label="Log"
			handle={null}
			onPlace={onPlace}
		/>
	);
	const box = list.getByRole('log', { hidden: true });
	const size = { height: 500 };
	Object.defineProperty(box, 'clientHeight', { get: () => size.height });
	Object.defineProperty(box, 'scrollHeight', { get: () => 1000 });
	const scrollTo = (top: number) => {
		box.scrollTop = top;
		box.dispatchEvent(new Event('scroll'));
	};
	act(() => laidOut());
	expect(box.scrollTop).toBe(500);
	return { box, size, scrollTo, following: () => onPlace.mock.lastCall?.[0] };
}

it('keeps following when the browser moves the text because the box changed size', () => {
	const { box, size, scrollTo, following } = atTheEnd();
	// As WebKitGTK did when a file was attached: the event comes before the
	// resize is reported.
	size.height = 440;
	act(() => scrollTo(482));
	act(() => laidOut());
	expect(box.scrollTop).toBe(560);
	expect(following()).toBe(true);
});

it('stops following when a person scrolls up', () => {
	const { box, scrollTo, following } = atTheEnd();
	act(() => scrollTo(300));
	act(() => laidOut());
	expect(box.scrollTop).toBe(300);
	expect(following()).toBe(false);
});

it('comes back to where it was being read, and to the end when that was the end', () => {
	const place: ReadingPlace = { at: null };
	const rows = ['a', 'b', 'c'].map((key) => ({ key, kind: 'text', guess: 40 }));
	const list = (pane: string) => (
		<WindowList
			key={pane}
			rows={rows}
			render={(r) => r.key}
			label="Log"
			handle={null}
			place={place}
		/>
	);
	const size = (name: 'clientHeight' | 'scrollHeight', px: number) =>
		vi.spyOn(Element.prototype, name, 'get').mockReturnValue(px);
	const sizes = [size('clientHeight', 500), size('scrollHeight', 1000)];
	const scrollTo = (top: number) =>
		act(() => {
			const box = screen.getByRole('log');
			box.scrollTop = top;
			box.dispatchEvent(new Event('scroll'));
		});
	// Rows are 400 px high, whichever element they are drawn in.
	const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
	const top = vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (
		this: HTMLElement
	) {
		return { a: 0, b: 400, c: 800 }[this.textContent ?? ''] ?? 0;
	});
	const { rerender } = render(list('one'));
	expect(screen.getByRole('log').scrollTop).toBe(500);
	scrollTo(450);
	expect(place.at).toEqual({ key: 'b', into: 50 });
	// In one step, as when the workspace splits a pane.
	rerender(list('two'));
	expect(screen.getByRole('log').scrollTop).toBe(450);
	scrollTo(500);
	rerender(list('three'));
	expect(place.at).toBeNull();
	expect(screen.getByRole('log').scrollTop).toBe(500);
	for (const spy of [...sizes, height, top]) spy.mockRestore();
});
