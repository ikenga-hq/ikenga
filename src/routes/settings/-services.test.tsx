// Settings › Services: every service with what uses it and its state; keys can
// be replaced or removed, never read; "couldn't tell" is never "missing".

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	apps: {} as Record<string, string[]>,
	kernelDown: false,
	locked: false,
	writable: true,
	keys: [] as string[],
	secretsSet: vi.fn(),
	secretsDelete: vi.fn(),
	confirm: vi.fn(async () => true),
}));

vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	pkgKernelStatus: vi.fn(async () => {
		if (h.kernelDown) throw new Error('kernel down');
		return {
			installed: Object.keys(h.apps).map((id) => ({ id, install_path: id, enabled: true })),
		};
	}),
	pkgPreviewManifest: vi.fn(async (id: string) => ({
		name: id,
		permissions: { 'vault.keys': h.apps[id] },
	})),
	secretsVaultStatus: vi.fn(async () => ({
		available: true,
		locked: h.locked,
		writable: h.writable,
	})),
	secretsListKeys: vi.fn(async () => [...h.keys]),
	secretsSet: h.secretsSet,
	secretsDelete: h.secretsDelete,
	supabaseConfigGet: vi.fn(async () => null),
	detectAgents: vi.fn(async () => []),
	iykeMcpInfo: vi.fn(async () => ({ path: '/opt/iyke', present: true, source: 'bundled' })),
}));
vi.mock('@/lib/transport/dialog-shim', () => ({ confirm: h.confirm }));
vi.mock('@/shell/secrets/unlock-sheet', () => ({ useUnlockSheet: () => ({ open: vi.fn() }) }));
vi.mock('@tanstack/react-router', async (orig) => ({
	...(await orig<typeof import('@tanstack/react-router')>()),
	Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

import { Route } from './services';

function mount() {
	const Page = Route.options.component as ComponentType;
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<Page />
		</QueryClientProvider>
	);
}
const service = async (id: string) => {
	await waitFor(() => expect(document.querySelector(`[data-service="${id}"]`)).toBeTruthy());
	return document.querySelector<HTMLElement>(`[data-service="${id}"]`)!;
};

beforeEach(() => {
	h.apps = { Outbound: ['RESEND_API_KEY'], Sales: ['STRIPE_SECRET_KEY'] };
	h.kernelDown = false;
	h.locked = false;
	h.writable = true;
	h.keys = ['STRIPE_SECRET_KEY'];
	h.secretsSet.mockReset().mockImplementation(async (k: string) => void h.keys.push(k));
	h.secretsDelete.mockReset().mockImplementation(async (k: string) => {
		h.keys = h.keys.filter((x) => x !== k);
	});
	h.confirm.mockClear();
});
afterEach(cleanup);

describe('Settings › Services', () => {
	it('shows what uses each service and its state, what needs setup first', async () => {
		mount();
		expect((await service('resend')).textContent).toBe('Sends email · used by Outbound');
		expect((await service('resend')).dataset.state).toBe('key_missing');
		expect((await service('stripe')).dataset.state).toBe('set_up');
		expect((await service('twenty')).dataset.state).toBe('not_used');
		const titles = screen.getAllByRole('heading', { level: 2 }).map((e) => e.textContent);
		expect(titles.slice(0, 3)).toEqual(['Needs setup', 'Set up', 'Not used']);
		// Gone for good: three buttons that never worked, and a vault "below".
		expect(document.body.textContent).not.toMatch(/Bridge API|vault below/i);
	});

	it('sets one up; the typed key isn’t kept', async () => {
		mount();
		await service('resend');
		await userEvent.click(screen.getByRole('button', { name: 'Set up Resend' }));
		await userEvent.type(screen.getByTestId('service-field-resend-api_key'), 're_123');
		await userEvent.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(async () => expect((await service('resend')).dataset.state).toBe('set_up'));
		expect(h.secretsSet).toHaveBeenCalledWith('RESEND_API_KEY', 're_123');
		await userEvent.click(screen.getByRole('button', { name: 'Manage Resend' }));
		expect(screen.getByTestId<HTMLInputElement>('service-field-resend-api_key').value).toBe('');
		expect(document.body.textContent).not.toContain('re_123');
	});

	it('removes only what is saved, and says who needs it', async () => {
		mount();
		await service('stripe');
		await userEvent.click(screen.getByRole('button', { name: 'Manage Stripe' }));
		await userEvent.click(screen.getByRole('button', { name: 'Remove…' }));
		expect(String(h.confirm.mock.calls[0]?.at(0))).toMatch(/^Sales can’t use Stripe/);
		await waitFor(async () => expect((await service('stripe')).dataset.state).toBe('key_missing'));
		expect(h.secretsDelete.mock.calls).toEqual([['STRIPE_SECRET_KEY']]);
	});

	it('a key that couldn’t be saved keeps the dialog open and says why', async () => {
		h.secretsSet.mockRejectedValue(new Error('disk full'));
		mount();
		await service('resend');
		await userEvent.click(screen.getByRole('button', { name: 'Set up Resend' }));
		await userEvent.type(screen.getByTestId('service-field-resend-api_key'), 're_123');
		await userEvent.click(screen.getByRole('button', { name: 'Save' }));
		expect((await screen.findByRole('alert')).textContent).toBe('Couldn’t save it: disk full');
	});

	it('locked: says it can’t tell, and offers to unlock', async () => {
		h.locked = true;
		mount();
		const resend = await service('resend');
		expect(resend.dataset.state).toBe('unknown');
		expect(resend.textContent).toMatch(/Couldn’t check: your secrets are locked/);
		expect(screen.getByRole('button', { name: 'Unlock' })).toBeTruthy();
		expect(screen.queryByRole('button', { name: /Set up/ })).toBeNull();
	});

	it('read-only: no buttons that can’t work', async () => {
		h.writable = false;
		mount();
		await service('resend');
		expect(screen.queryByRole('button', { name: /Set up|Manage/ })).toBeNull();
		expect(screen.getByText(/Keys can’t be changed from here/)).toBeTruthy();
	});

	it('a failed read of the packages is an error, not "nothing uses these"', async () => {
		h.kernelDown = true;
		mount();
		const alert = await screen.findByRole('alert');
		expect(alert.textContent).toMatch(/Couldn’t read your installed packages.*kernel down/);
		expect(document.querySelector('[data-service]')).toBeNull();
		expect(within(alert).getByRole('button', { name: 'Try again' })).toBeTruthy();
	});
});
