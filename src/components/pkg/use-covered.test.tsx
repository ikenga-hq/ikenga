import { act, cleanup, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useCovered } from './use-covered';

function Page() {
	const ref = useRef<HTMLDivElement>(null);
	return (
		<div ref={ref} data-rect="100,100,400,400">
			{useCovered(ref) ? 'aside' : 'shown'}
		</div>
	);
}
const add = (html: string) => {
	const el = document.createElement('div');
	el.innerHTML = html;
	document.body.append(el);
	return el;
};
const soon = () => act(() => new Promise((r) => setTimeout(r, 150)));

beforeEach(() => {
	vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
		const [x = 0, y = 0, w = 0, h = 0] = (this.getAttribute('data-rect') ?? '')
			.split(',')
			.map(Number);
		return new DOMRect(x, y, w, h);
	});
});
afterEach(() => {
	cleanup();
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

it('moves aside for a menu over it, and comes back', async () => {
	render(<Page />);
	const menu = add('<div data-radix-popper-content-wrapper data-rect="300,50,200,200"></div>');
	await soon();
	expect(screen.getByText('aside')).toBeTruthy();
	menu.remove();
	await soon();
	expect(screen.getByText('shown')).toBeTruthy();
});

it('sees one that is put in its place a moment later', async () => {
	render(<Page />);
	const menu = add('<div role="dialog" data-rect="0,-900,200,200"></div>');
	menu.firstElementChild?.setAttribute('data-rect', '150,150,200,200');
	await soon();
	expect(screen.getByText('aside')).toBeTruthy();
});

it('sees one inside the layout, and rests while a list is always there', async () => {
	render(<Page />);
	const inside = add('<div><div role="listbox" data-rect="600,0,99,99"></div><p></p></div>');
	await act(() => new Promise((r) => setTimeout(r, 400)));
	const looks = vi.spyOn(document, 'querySelectorAll');
	await act(() => new Promise((r) => setTimeout(r, 400)));
	expect(looks).not.toHaveBeenCalled();
	const palette = document.createElement('div');
	palette.setAttribute('role', 'dialog');
	palette.setAttribute('data-rect', '100,100,300,50');
	inside.querySelector('p')?.append(palette);
	await soon();
	expect(screen.getByText('aside')).toBeTruthy();
});

it('stays for one beside it, and for a hint', async () => {
	render(<Page />);
	add('<div role="menu" data-rect="500,100,200,200"></div>');
	add(
		'<div data-radix-popper-content-wrapper data-rect="300,90,50,50"><i role="tooltip"></i></div>'
	);
	await soon();
	expect(screen.getByText('shown')).toBeTruthy();
});
