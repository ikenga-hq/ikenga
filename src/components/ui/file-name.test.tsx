import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { endingAt, FileName } from './file-name';

afterEach(cleanup);

it.each([
	['splits-rounding.ts', 'splits-round', 'ing.ts'],
	['splits-rounding.test.ts', 'splits-round', 'ing.test.ts'],
	['0042_split_remainder.sql', '0042_split_remain', 'der.sql'],
	['a-folder-with-a-long-name', 'a-folder-with-a-lon', 'g-name'],
	['.eslintrc-for-tests.json', '.eslintrc-for-te', 'sts.json'],
	// A date or a sentence isn't an ending.
	['notes. from last week’s meeting', 'notes. from last week’s m', 'eeting'],
])('%s keeps its ending', (name, head, tail) => {
	expect([name.slice(0, endingAt(name)), name.slice(endingAt(name))]).toEqual([head, tail]);
});

it('a screen reader gets the whole name, once', () => {
	const { container } = render(<FileName name="splits-rounding.test.ts" />);
	const read = [...container.querySelectorAll('span span')].filter(
		(s) => !s.closest('[aria-hidden]')
	);
	expect(read.map((s) => s.textContent)).toEqual(['splits-rounding.test.ts']);
});

it('a short one is left alone', () => {
	const { container } = render(<FileName name="round.test.ts" />);
	expect(container.innerHTML).not.toContain('aria-hidden');
	expect(container.textContent).toBe('round.test.ts');
});
