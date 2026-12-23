import { act, cleanup, render, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { COVER, useCoverContainer, useCoverFocus } from './cover';

function Cover({
	level = COVER.page as number,
	name = 'data-a' as const,
}: {
	level?: number;
	name?: `data-${string}`;
}) {
	const container = useCoverContainer(level, name);
	const first = useRef<HTMLInputElement | null>(null);
	useCoverFocus(container, first);
	if (!container) return null;
	return createPortal(
		<>
			<input ref={first} aria-label={`${name} first`} />
			<input aria-label={`${name} second`} />
		</>,
		container
	);
}
const field = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
const inert = (sel: string) => document.querySelector(sel)?.hasAttribute('inert');

let app: HTMLElement;
beforeEach(() => {
	app = document.createElement('div');
	app.id = 'app';
	app.innerHTML = '<button type="button" id="behind">x</button>';
	document.body.appendChild(app);
});
afterEach(() => {
	cleanup();
	app.remove();
});

describe('a cover', () => {
	it('takes everything else out of reach, and gives it back', async () => {
		const ui = render(<Cover />);
		expect(inert('#app')).toBe(true);
		const later = document.createElement('div');
		later.id = 'later';
		document.body.appendChild(later);
		await waitFor(() => expect(inert('#later')).toBe(true));
		await waitFor(() => expect(document.activeElement).toBe(field('data-a first')));
		ui.unmount();
		expect(inert('#app')).toBe(false);
		expect(inert('#later')).toBe(false);
		later.remove();
	});

	it('with two, only the higher can be reached, whichever came first', () => {
		const page = render(<Cover name="data-a" />);
		const lock = render(<Cover name="data-b" level={COVER.lock} />);
		expect([inert('[data-a]'), inert('[data-b]'), inert('#app')]).toEqual([true, false, true]);
		// The page goes away under the lock: the app stays out of reach.
		page.unmount();
		expect([inert('[data-b]'), inert('#app')]).toEqual([false, true]);
		const again = render(<Cover name="data-a" />);
		expect([inert('[data-a]'), inert('[data-b]')]).toEqual([true, false]);
		lock.unmount();
		expect([inert('[data-a]'), inert('#app')]).toEqual([false, true]);
		again.unmount();
		expect(inert('#app')).toBe(false);
	});

	it('keeps keys from what is behind, and leaves focus where someone put it', async () => {
		const seen: string[] = [];
		const listen = (e: KeyboardEvent) => seen.push(e.key);
		window.addEventListener('keydown', listen);
		render(<Cover />);
		await waitFor(() => expect(document.activeElement).toBe(field('data-a first')));
		act(() => field('data-a second').focus());
		window.dispatchEvent(new Event('focus'));
		expect(document.activeElement).toBe(field('data-a second'));
		for (const from of [field('data-a second'), document.getElementById('behind')!]) {
			from.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
			from.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
		}
		expect(seen).toEqual([]);
		window.removeEventListener('keydown', listen);
	});
});
