// What the review shows when an update asks for more: only what is new, in
// words, with the exact target.

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PkgTrustReview } from '@/lib/tauri-cmd';
import { TrustReviewModal } from './trust-review-modal';

afterEach(cleanup);

const review = (now: object, over: Partial<PkgTrustReview> = {}): PkgTrustReview => ({
	pkg_id: 'com.x.git',
	manifest_version: '0.7.0',
	old_capabilities: JSON.stringify({
		capabilities: null,
		permissions: { net: ['https://api.github.com'] },
	}),
	new_capabilities: JSON.stringify(now),
	prior_approved_at_ms: 1,
	...over,
});

describe('an update that asks for more', () => {
	it('shows what is new and leaves out what was already allowed', () => {
		render(
			<TrustReviewModal
				open
				onOpenChange={() => {}}
				initialReviews={[
					review({
						capabilities: null,
						permissions: { net: ['https://api.github.com', 'https://api.linear.app'] },
					}),
				]}
			/>
		);
		const row = screen.getByTestId('trust-review-row-com.x.git');
		expect(within(row).getByText('Says it uses a website')).toBeTruthy();
		expect(within(row).getByText('api.linear.app')).toBeTruthy();
		expect(within(row).queryByText('api.github.com')).toBeNull();
	});

	it('a change there are no words for is shown as it is, without asking', () => {
		render(
			<TrustReviewModal
				open
				onOpenChange={() => {}}
				initialReviews={[
					review({
						capabilities: { webview: { child_webviews: true } },
						permissions: { net: ['https://api.github.com'] },
					}),
				]}
			/>
		);
		expect(screen.getByText(/child_webviews/)).toBeTruthy();
	});

	it('an entry that can’t be listed is shown as it is, and never as “nothing new”', () => {
		render(
			<TrustReviewModal
				open
				onOpenChange={() => {}}
				initialReviews={[
					review({ capabilities: null, permissions: { net: ['https://api.github.com', ''] } }),
				]}
			/>
		);
		expect(screen.queryByText(/nothing new/)).toBeNull();
		expect(screen.getByText('Asked for now')).toBeTruthy();
	});

	it('approving answers for that package', async () => {
		const onApprove = vi.fn().mockResolvedValue(undefined);
		render(
			<TrustReviewModal
				open
				onOpenChange={() => {}}
				initialReviews={[
					review({ capabilities: null, permissions: { 'shell.execute': ['git'] } }),
				]}
				onApprove={onApprove}
				onReject={vi.fn()}
			/>
		);
		expect(screen.getByText('Run a program, with access to your files')).toBeTruthy();
		fireEvent.click(screen.getByTestId('trust-review-approve-com.x.git'));
		await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));
		expect(onApprove).toHaveBeenCalledWith('com.x.git');
	});
});
