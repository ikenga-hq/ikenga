// The People page has two views, People and Roles. Profile, Devices and the
// audit log are pages of their own, so they carry no strip.

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The router-driven strip, reduced to plain links (no router in this test).
vi.mock('@/components/ui/segmented', () => ({
	SegmentedLinks: ({
		items,
		ariaLabel,
	}: {
		items: { to: string; label: string }[];
		ariaLabel: string;
	}) => (
		<nav aria-label={ariaLabel}>
			{items.map((i) => (
				<a key={i.to} href={i.to}>
					{i.label}
				</a>
			))}
		</nav>
	),
}));

import { PeopleHeader } from './frame';

afterEach(cleanup);

describe('what sits under a People page’s name', () => {
	it.each(['members', 'policies'] as const)('%s: the People and Roles views', (tab) => {
		render(<PeopleHeader tab={tab} />);
		const links = screen.getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')]);
		expect(links).toEqual([
			['People', '/settings/members'],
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
