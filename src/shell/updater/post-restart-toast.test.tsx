import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const consumePendingRestartIfMatching = vi.fn();

vi.mock('@/lib/updater/post-restart', () => ({
	consumePendingRestartIfMatching: () => consumePendingRestartIfMatching(),
}));

import { PostRestartUpdateToast } from './post-restart-toast';

beforeEach(() => {
	consumePendingRestartIfMatching.mockReset();
});
afterEach(cleanup);

describe('<PostRestartUpdateToast />', () => {
	it('renders nothing when there is no matching marker', async () => {
		consumePendingRestartIfMatching.mockResolvedValue(null);
		const { container } = render(<PostRestartUpdateToast />);
		await waitFor(() => expect(consumePendingRestartIfMatching).toHaveBeenCalled());
		expect(container.textContent).toBe('');
	});

	it('shows the version when a marker matches, and claims nothing about sessions', async () => {
		consumePendingRestartIfMatching.mockResolvedValue({
			version: '0.9.1',
			notes: '',
			at: Date.now(),
		});

		render(<PostRestartUpdateToast />);

		await waitFor(() => expect(screen.getByText('0.9.1')).toBeTruthy());
		expect(document.body.textContent).not.toMatch(/session/);
	});
});
