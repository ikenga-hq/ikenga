// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useFocusTrap } from './focus';

let frames: FrameRequestCallback[] = [];
beforeEach(() => {
	frames = [];
	vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
	// jsdom lays nothing out, so every element looks hidden.
	vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockReturnValue(document.body);
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function Overlay() {
	const ref = useRef<HTMLDivElement | null>(null);
	useFocusTrap(ref, { enabled: true });
	return (
		<div ref={ref}>
			<input aria-label="Field" />
			<button type="button">Actions only</button>
		</div>
	);
}

describe('useFocusTrap()', () => {
	it('moves focus into the overlay, a frame after it opens', () => {
		render(<Overlay />);
		expect(document.activeElement).toBe(document.body);
		for (const f of frames) f(0);
		expect(document.activeElement).toBe(screen.getByLabelText('Field'));
	});

	it('leaves focus where someone put it before that frame', () => {
		render(<Overlay />);
		const button = screen.getByRole('button');
		button.focus();
		for (const f of frames) f(0);
		expect(document.activeElement).toBe(button);
	});
});
