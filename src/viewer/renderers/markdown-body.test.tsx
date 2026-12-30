import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/home', () => ({
	loadHome: async () => '/h',
	getHomeSync: () => '/h',
	shortPath: (p: string) => p,
}));
vi.mock('@/lib/tauri-cmd', async (o) => ({
	...(await o<object>()),
	viewerServe: async () => ({ token: 't', url: '/v/t/' }),
	viewerPort: async () => 1,
	viewerStop: async () => {},
}));

import { leftOut, MarkdownBody } from './markdown-body';

let n = 0;
let path = '';
beforeEach(() => {
	path = `/w/${n++}.md`;
});
afterEach(cleanup);
const DOC = `![one](https://a.example/1.png) <img src="//b.example/2.png" alt="two">

<picture><source srcset="https://c.example/3.png"><img src="https://a.example/3.png" alt="three"></picture>

![by name][r] ![here](here.png)

[r]: https://a.example/4.png
`;

it('pictures from the internet are named, not loaded, until someone wants them', async () => {
	const { container, unmount } = render(<MarkdownBody path={path} text={DOC} />);
	expect(await screen.findByText(/^4 pictures from a\.example and 1 other place aren’t shown/)).toBeTruthy();
	await vi.waitFor(() => expect(container.querySelector('img')?.src).toBe('http://localhost:1/v/t/here.png'));
	expect(container.querySelectorAll('img')).toHaveLength(1);
	expect(container.querySelector('source')).toBeNull();
	for (const alt of ['one', 'two', 'three', 'by name']) expect(screen.getByText(alt)).toBeTruthy();

	const show = screen.getByRole('button', { name: 'Show pictures' });
	// An agent can't have them fetched.
	expect(show.closest('[data-person-only]')).not.toBeNull();
	fireEvent.click(show);
	expect(container.querySelectorAll('img')).toHaveLength(5);
	expect(container.querySelector('source')).not.toBeNull();
	expect(screen.queryByText(/aren’t shown/)).toBeNull();
	// The next time it is opened, too. Another file is asked about for itself.
	unmount();
	const again = render(<MarkdownBody path={path} text={DOC} />);
	expect(again.container.querySelectorAll('img').length).toBeGreaterThan(3);
	again.unmount();
	render(<MarkdownBody path="/w/other.md" text={DOC} />);
	expect(await screen.findByText(/aren’t shown/)).toBeTruthy();
});

it('says how many, and from where', () => {
	expect(leftOut([])).toBe('');
	expect(leftOut(['a.b'])).toMatch(/^1 picture from a\.b isn’t shown\./);
	expect(leftOut(['a.b', 'a.b'])).toMatch(/^2 pictures from a\.b aren’t shown\. .*that place/);
	expect(leftOut(['a.b', 'c', 'd'])).toMatch(/^3 pictures from a\.b and 2 other places aren’t/);
});
