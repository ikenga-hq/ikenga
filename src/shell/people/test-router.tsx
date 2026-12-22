// The router, reduced to plain links, for tests that render one page.

import type { ReactNode } from 'react';

let search: Record<string, string> = {};
/** What `useSearch` reads, as the page's address would have it. */
export const setSearch = (next: Record<string, string>) => {
	search = next;
};

export const linkOnly = {
	Link: ({
		to,
		search: query,
		activeProps: _active,
		children,
		...rest
	}: {
		to: string;
		search?: Record<string, string>;
		activeProps?: unknown;
		children: ReactNode;
	}) => (
		<a href={query ? `${to}?${new URLSearchParams(query)}` : to} {...rest}>
			{children}
		</a>
	),
	useSearch: ({ select }: { select: (s: Record<string, string>) => unknown }) => select(search),
};
