// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installPersonOnly, isPersonOnly, personOnly } from './person-only';

const press = vi.fn();
let off = () => {};
beforeEach(() => {
	press.mockReset();
	off = installPersonOnly();
	render(
		<>
			<button type="button" {...personOnly} onClick={press}>
				<span>End it</span>
			</button>
			<button type="button" onClick={press}>
				Open
			</button>
		</>
	);
});
afterEach(() => {
	off();
	cleanup();
});

it('a script’s click does nothing there, and works everywhere else', () => {
	screen.getByRole('button', { name: 'End it' }).click();
	fireEvent.click(screen.getByText('End it'));
	expect(press).not.toHaveBeenCalled();
	screen.getByRole('button', { name: 'Open' }).click();
	expect(press).toHaveBeenCalledTimes(1);
});

it('knows what is inside such a button', () => {
	expect(isPersonOnly(screen.getByText('End it'))).toBe(true);
	expect(isPersonOnly(screen.getByText('Open'))).toBe(false);
});
