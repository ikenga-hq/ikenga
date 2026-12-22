// Settings › Integrations › Connectors: every connector an installed app
// needs is listed, set up or not, and "nothing to list" says why.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	apps: {} as Record<string, string[]>,
	kernelDown: false,
	vaultKeys: [] as string[],
	secretsSet: vi.fn(),
}));

vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	pkgKernelStatus: vi.fn(async () => {
		if (mocks.kernelDown) throw new Error('kernel down');
		return {
			installed: Object.keys(mocks.apps).map((id) => ({ id, install_path: id, enabled: true })),
		};
	}),
	pkgPreviewManifest: vi.fn(async (id: string) => ({
		name: id,
		permissions: { 'vault.keys': mocks.apps[id] },
	})),
	secretsVaultStatus: vi.fn(async () => ({ available: true })),
	secretsListKeys: vi.fn(async () => mocks.vaultKeys),
	secretsSet: mocks.secretsSet,
}));

import { ConnectorCardsSection } from './connector-cards';

function renderCards() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<ConnectorCardsSection />
		</QueryClientProvider>
	);
}

beforeEach(() => {
	mocks.apps = { 'com.x.mail': ['RESEND_API_KEY'], 'com.x.sales': ['STRIPE_SECRET_KEY'] };
	mocks.kernelDown = false;
	mocks.vaultKeys = [];
	mocks.secretsSet.mockReset();
});
afterEach(cleanup);

describe('ConnectorCardsSection', () => {
	it('keeps a configured connector listed and editable, after the ones needing setup', async () => {
		mocks.vaultKeys = ['RESEND_API_KEY'];
		renderCards();
		const resend = await screen.findByTestId('connector-card-resend');
		expect(resend.dataset.status).toBe('configured');
		const order = screen.getAllByTestId(/^connector-card-(resend|stripe)$/).map((e) => e.dataset.testid);
		expect(order).toEqual(['connector-card-stripe', 'connector-card-resend']);

		expect(screen.getByTestId('connector-card-toggle-resend').textContent).toBe('Edit');
		await userEvent.click(screen.getByTestId('connector-card-toggle-resend'));
		expect(screen.getByText(/Saving replaces them/)).toBeDefined();
	});

	it('stays listed after it is saved, and does not keep the typed secret', async () => {
		mocks.secretsSet.mockImplementation(async (key: string) => {
			mocks.vaultKeys = [key];
		});
		renderCards();
		await userEvent.click(await screen.findByTestId('connector-card-toggle-resend'));
		await userEvent.type(screen.getByTestId('connector-card-field-resend-api_key'), 're_123');
		await userEvent.click(screen.getByTestId('connector-card-save-resend'));
		await waitFor(() =>
			expect(screen.getByTestId('connector-card-resend').dataset.status).toBe('configured')
		);
		expect(mocks.secretsSet).toHaveBeenCalledWith('RESEND_API_KEY', 're_123');
		await userEvent.click(screen.getByTestId('connector-card-toggle-resend'));
		const field = screen.getByTestId<HTMLInputElement>('connector-card-field-resend-api_key');
		expect(field.value).toBe('');
	});

	it('says so when no installed app needs a connector', async () => {
		mocks.apps = { 'com.x.plain': [] };
		renderCards();
		expect(await screen.findByText('None of your installed apps need a connector.')).toBeDefined();
	});

	it('a failed read of the installed apps is an error, not "none"', async () => {
		mocks.kernelDown = true;
		renderCards();
		expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn't read your installed apps/);
	});
});
