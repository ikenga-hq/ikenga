import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	browser: true,
	downloadFile: vi.fn(async (_p: string) => {}),
}));
vi.mock('@/lib/transport', async (o) => ({ ...(await o<object>()), isBrowserHost: () => h.browser }));
vi.mock('@/lib/transport/fs-download', () => ({ downloadFile: h.downloadFile }));

import { FileProblem } from './file-problem';

beforeEach(() => {
	h.browser = true;
	h.downloadFile.mockClear();
});
afterEach(cleanup);
const buttons = () => screen.queryAllByRole('button').map((b) => b.textContent);

it('one that is too large can be saved, or opened elsewhere', () => {
	const big = { kind: 'too-large', size: 222298112 } as const;
	render(<FileProblem path="/srv/big.json" problem={big} onRetry={() => {}} />);
	expect(screen.getByText('It is 212 MB. The limit is 25 MB.')).toBeTruthy();
	expect(buttons()).toEqual(['Download']);
	fireEvent.click(screen.getByRole('button', { name: 'Download' }));
	expect(h.downloadFile).toHaveBeenCalledWith('/srv/big.json');
	cleanup();
	h.browser = false;
	render(<FileProblem path="/srv/big.json" problem={big} />);
	expect(buttons()).toEqual(['Open in another app']);
});

it('one that is kept online is downloaded when someone says so', () => {
	const open = vi.fn();
	const online = { kind: 'online-only', size: 12 * 1024 * 1024 } as const;
	render(<FileProblem path="C:\\Users\\a\\OneDrive\\x.pdf" problem={online} onOpen={open} />);
	expect(screen.getByText(/downloads it \(12 MB\)/)).toBeTruthy();
	// Another app would download it as well, without a word.
	expect(buttons()).toEqual(['Download and open']);
	fireEvent.click(screen.getByRole('button'));
	expect(open).toHaveBeenCalled();
});

it('when nothing answered, it looks again once there is a connection', () => {
	const again = vi.fn();
	const { rerender } = render(
		<FileProblem path="/a" problem={{ kind: 'no-answer' }} onRetry={again} />
	);
	window.dispatchEvent(new Event('online'));
	expect(again).toHaveBeenCalledTimes(1);
	rerender(<FileProblem path="/a" problem={{ kind: 'broken' }} onRetry={again} />);
	window.dispatchEvent(new Event('online'));
	expect(again).toHaveBeenCalledTimes(1);
	// Looking again mends no broken file.
	expect(buttons()).toEqual(['Download']);
});

it('what the system said is there for a report', () => {
	render(<FileProblem path="/a.pdf" problem={{ kind: 'other', detail: 'odd (os error 5)' }} />);
	expect(screen.getByText('Details').closest('details')?.textContent).toContain('odd (os error 5)');
});
