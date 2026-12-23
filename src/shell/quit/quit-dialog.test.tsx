import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useLeaveAsk } from '@/lib/quit/quit';
import { QuitDialog } from './quit-dialog';

afterEach(cleanup);

it('shows what it saves, and lets the person stay', async () => {
	render(<QuitDialog />);
	const cancel = vi.fn();
	useLeaveAsk.setState({ saving: ['a.md', 'b.md'], cancel });
	expect(await screen.findByRole('dialog', { name: 'Saving 2 files…' })).toBeTruthy();
	fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
	expect(cancel).toHaveBeenCalledTimes(1);
});
