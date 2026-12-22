import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', () => ({
	Link: ({ to, children, ...rest }: { to: string; children: ReactNode }) => (
		<a href={to} {...rest}>
			{children}
		</a>
	),
}));

import { NgwaTabs } from './ngwa-tabs';

afterEach(cleanup);

it('a tab shows only its name, plus the real counts on Installed', () => {
	render(<NgwaTabs activeTab="installed" installedCount={14} pkgCount={6} />);
	expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
		'Installed14· 6 pkgs',
		'Store',
		'Scopes',
		'Health',
		'Create',
	]);
});
