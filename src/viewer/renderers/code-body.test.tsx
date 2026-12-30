import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { CodeBody } from './code-body';

afterEach(cleanup);
const TEXT = Array.from({ length: 450 }, (_, i) => (i === 299 ? '\tif (a) go();' : `line ${i + 1}`)).join('\n');

it('without its colours it is still the text, and the line asked for is marked', () => {
	const { container, rerender } = render(<CodeBody path="/a.ts" text={TEXT} line={300} col={3} />);
	expect([...container.querySelectorAll('pre')].map((p) => p.textContent).join('\n')).toBe(TEXT);
	const mark = container.querySelector<HTMLElement>('[data-line]');
	expect(mark?.dataset.line).toBe('300');
	expect(mark?.style.top).toBe(`${299 * 18}px`);
	// After the tab and the first letter; its block begins at line 201.
	const caret = container.querySelector<HTMLElement>('[data-col]');
	expect(caret?.style.left).toBe('9ch');
	expect(caret?.style.top).toBe(`${99 * 18 + 2}px`);
	expect(container.querySelectorAll('[data-col]')).toHaveLength(1);
	// One that isn't there: the last.
	rerender(<CodeBody path="/a.ts" text={TEXT} line={9999} />);
	expect(container.querySelector<HTMLElement>('[data-line]')?.dataset.line).toBe('450');
	expect(container.querySelector('[data-col]')).toBeNull();
	rerender(<CodeBody path="/a.ts" text={TEXT} />);
	expect(container.querySelector('[data-line]')).toBeNull();
	expect(screen.getByRole('document', { name: 'File text' }).tabIndex).toBe(0);
});
