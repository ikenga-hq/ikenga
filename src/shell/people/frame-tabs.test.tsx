// The People page has three views, each a page with an address. Profile,
// Devices and the audit log are pages of their own, so they carry no strip.

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', async () => (await import('./test-router')).linkOnly);

import { PeopleHeader, PeopleTabs } from './frame';

afterEach(cleanup);

describe('what sits under a People page’s name', () => {
	it('the People, Links to files and Roles views', () => {
		render(<PeopleTabs />);
		const links = screen.getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')]);
		expect(links).toEqual([
			['People', '/settings/members'],
			['Links to files', '/settings/links'],
			['Roles', '/settings/policies'],
		]);
	});

	it.each(['profile', 'devices'] as const)('%s: nothing', (tab) => {
		const { container } = render(<PeopleHeader tab={tab} />);
		expect(container.innerHTML).toBe('');
	});

	it('audit: the scope switch, with both scopes live, and no views', () => {
		render(<PeopleHeader tab="audit" scope="personal" onScope={() => {}} />);
		expect(screen.queryByRole('link')).toBeNull();
		expect(screen.getAllByRole('button').map((b) => (b as HTMLButtonElement).disabled)).toEqual([
			false,
			false,
		]);
	});
});
