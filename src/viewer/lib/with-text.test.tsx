import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	read: vi.fn(),
	stat: vi.fn(async () => ({ size: 5_000_000 })),
	allowed: [] as string[],
}));
vi.mock('@/lib/tauri-cmd', async (o) => ({
	...(await o<object>()),
	fsRead: h.read,
	fsStat: h.stat,
	allowFetch: (p: string) => h.allowed.push(p),
}));

import { WithText } from './with-text';

const bytes = (...b: number[]) => ({ bytes: b, mime: 'text/plain' });
const show = () => render(<WithText path="/w/a.txt">{(t) => <pre>{t}</pre>}</WithText>);
beforeEach(() => {
	h.read.mockReset();
	h.allowed = [];
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

it('is read again when asked, and says what became of it', async () => {
	h.read.mockRejectedValueOnce(new Error('read failed: file_in_use: x (os error 32)'));
	show();
	expect(await screen.findByText('Another program is using this file')).toBeTruthy();
	h.read.mockResolvedValueOnce(bytes(104, 105));
	fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
	expect(await screen.findByText('hi')).toBeTruthy();
});

it('one kept online is asked for only by a click', async () => {
	h.read.mockRejectedValueOnce(new Error('file_online_only: 7'));
	show();
	const get = await screen.findByRole('button', { name: 'Download and open' });
	expect(h.allowed).toEqual([]);
	h.read.mockResolvedValueOnce(bytes(104, 105));
	fireEvent.click(get);
	expect(await screen.findByText('hi')).toBeTruthy();
	expect(h.allowed).toEqual(['/w/a.txt']);
});

it('what is no text is shown as text only when wanted; UTF-16 is text', async () => {
	h.read.mockResolvedValueOnce(bytes(77, 90, 0, 1));
	show();
	expect(await screen.findByText('This doesn’t look like text')).toBeTruthy();
	fireEvent.click(screen.getByRole('button', { name: 'Show it anyway' }));
	expect(screen.getByText(/^MZ/)).toBeTruthy();
	cleanup();
	h.read.mockResolvedValueOnce(bytes(0xff, 0xfe, 104, 0, 105, 0));
	show();
	expect(await screen.findByText('hi')).toBeTruthy();
	cleanup();
	h.read.mockResolvedValueOnce(bytes());
	show();
	expect(await screen.findByText('This file is empty')).toBeTruthy();
});

it('a slow one says after a while that it is still opening, and how large it is', async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	h.read.mockReturnValue(new Promise(() => {}));
	show();
	expect(screen.getByRole('status').textContent).toBe('Opening…');
	await vi.advanceTimersByTimeAsync(2100);
	expect(screen.getByRole('status').textContent).toBe('Still opening. It is 4.8 MB.');
});
