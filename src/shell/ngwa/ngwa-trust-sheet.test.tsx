import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NgwaTrustSheet, operatorPolicy } from './ngwa-trust-sheet';
import type { AccessStatus } from '@/lib/access/client';
import type { NgwaItem } from '@ikenga/contract';
import * as tauriCmd from '@/lib/tauri-cmd';

const access = vi.hoisted(() => ({ status: null as unknown }));

vi.mock('@/lib/tauri-cmd', () => ({
	pkgTrustGrant: vi.fn(),
	pkgTrustRevoke: vi.fn(),
	// `access_status` (G-ACCESS §5.8): T0 unless a test sets a T1 status.
	invoke: vi.fn((cmd: string) =>
		cmd === 'access_status' && access.status
			? Promise.resolve(access.status)
			: Promise.reject(new Error('store_unavailable: none'))
	),
}));

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	access.status = null;
});

function t1Status(over: Partial<AccessStatus> = {}): AccessStatus {
	return {
		tier: 't1',
		store: 'ok',
		principal: { principalId: 'p', username: 'ada', isAdmin: false },
		credential: { via: 'device', deviceId: 'd', tier: 'dispatch' },
		caps: ['files', 'sessions', 'dispatch'],
		adminStrength: false,
		publicUrl: null,
		sharingEnabled: true,
		share: null,
		...over,
	};
}

describe('NgwaTrustSheet remote split (G-ACCESS §5.8, G-62)', () => {
	it('the desktop (T0) has no operator-policy block', () => {
		expect(operatorPolicy({ id: 'com.ikenga.tasks' }, null)).toBeNull();
		expect(operatorPolicy({ id: 'com.ikenga.tasks' }, { ...t1Status(), tier: 't0' })).toBeNull();
	});

	it('kernel pkgs are operator-installed; vault items need install in this context', () => {
		expect(operatorPolicy({ id: 'com.ikenga.tasks' }, t1Status())?.line).toMatch(
			/Whoever runs this server installs packages/
		);
		const vault = { id: 'skill:personal:grill' };
		expect(operatorPolicy(vault, t1Status())).toMatchObject({ canInstall: false });
		expect(operatorPolicy(vault, t1Status())?.line).toMatch(/This device can’t install packages/);
		const full = t1Status({
			caps: ['files', 'sessions', 'dispatch', 'approve', 'install', 'settings', 'secrets'],
		});
		expect(operatorPolicy(vault, full)).toMatchObject({ canInstall: true });
		const share = t1Status({
			caps: ['files', 'sessions', 'install'],
			share: {
				projectKey: 'o/royalti-co',
				projectName: 'royalti-co',
				ownerUsername: 'ned',
				role: 'operator',
				scope: 'project',
			},
		});
		expect(operatorPolicy(vault, share)?.line).toMatch(/for that project only/);
	});

	it('says what the server allows above what you allow, on a server with accounts', async () => {
		access.status = t1Status();
		renderWithClient(
			<NgwaTrustSheet
				open={true}
				onOpenChange={vi.fn()}
				item={makeItem({ id: 'com.ikenga.tasks' })}
				mode="review"
			/>
		);
		await waitFor(() => expect(screen.getByText('What this server allows')).toBeTruthy());
		expect(screen.getByText('What you allow')).toBeTruthy();
		expect(screen.getByText(/Whoever runs this server installs packages/)).toBeTruthy();
	});
});

function makeItem(partial: Partial<NgwaItem> = {}): NgwaItem {
	const id = partial.id ?? 'pkg-test';
	return {
		id,
		kind: 'app',
		name: 'pkg-test',
		display_name: 'Test Package',
		description: 'A package with sensitive permissions',
		version: '1.2.0',
		latest_version: '1.3.0',
		scope: { kind: 'personal' },
		origin: {
			source: 'registry',
			url: null,
			ref: null,
			resolved_version: '1.2.0',
			publisher: 'ikenga-hq',
			managed: true,
			auto_update: false,
			installed_at_ms: 1000,
			updated_at_ms: 1000,
		},
		state: 'enabled',
		runtime: null,
		trust: {
			state: 'needs_approval',
			signed: true,
			auto_trusted: false,
			review_pending: true,
			perms: {
				shell_execute: ['cargo build'],
				fs_write_outside_sandbox: ['/var/log'],
				net: ['api.github.com'],
				vault_keys: ['SECRET_TOKEN'],
			},
			last_granted_at_ms: null,
		},
		placements: [],
		usage: null,
		requires: [],
		required_by: [],
		owner_pkg_id: null,
		install_path: '/path/to/pkg',
		engines: ['claude'],
		...partial,
	};
}

function renderWithClient(ui: React.ReactElement) {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false },
		},
	});
	return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe('the approval sheet', () => {
	it('a review says each thing it asks for, with exactly what', () => {
		const item = makeItem();
		renderWithClient(
			<NgwaTrustSheet open={true} onOpenChange={vi.fn()} item={item} mode="review" />
		);

		const sheet = screen.getByRole('dialog', { name: 'Allow Test Package to run?' });
		for (const [says, exact] of [
			['Run a program on this computer', 'cargo build'],
			['Write files outside its own folder', '/var/log'],
			['Says it uses a website', 'api.github.com'],
			['Read a saved key, by name', 'SECRET_TOKEN'],
		]) {
			expect(within(sheet).getByText(says)).toBeDefined();
			expect(within(sheet).getByText(exact)).toBeDefined();
		}
		// It asks for all four, so nothing is said about what it doesn't.
		expect(sheet.textContent).not.toContain('does not ask');
		expect(within(sheet).getByRole('button', { name: 'Allow' })).toBeDefined();
	});

	it('an update shows only what is new', () => {
		const item = makeItem();
		renderWithClient(
			<NgwaTrustSheet
				open={true}
				onOpenChange={vi.fn()}
				item={item}
				mode="update"
				priorVersion="1.1.0"
				addedPermissions={['net · api.stripe.com', 'shell:exec · curl']}
			/>
		);

		const sheet = screen.getByRole('dialog', { name: 'Update Test Package to 1.2.0?' });
		expect(within(sheet).getByText('api.stripe.com')).toBeDefined();
		expect(within(sheet).getByText('curl')).toBeDefined();
		// What it already had is not listed again.
		expect(sheet.textContent).not.toContain('api.github.com');
		expect(within(sheet).getByRole('button', { name: 'Allow and update' })).toBeDefined();
		expect(within(sheet).getByRole('button', { name: 'Stay on 1.1.0' })).toBeDefined();
	});

	it('a stopped action says what it tried, exactly', () => {
		const item = makeItem();
		renderWithClient(
			<NgwaTrustSheet
				open={true}
				onOpenChange={vi.fn()}
				item={item}
				mode="violation"
				violationScopeKind="shell.execute"
				violationTarget="rm -rf /"
			/>
		);

		expect(
			screen.getByRole('dialog', { name: 'Test Package tried something it may not' })
		).toBeDefined();
		const tried = document.querySelector('[data-violation-target]');
		expect(tried?.textContent).toContain('run a program');
		expect(tried?.textContent).toContain('rm -rf /');
	});

	it('can’t be allowed while what it asks for is unknown', () => {
		const item = makeItem();
		renderWithClient(
			<NgwaTrustSheet
				open={true}
				onOpenChange={vi.fn()}
				item={{ ...item, trust: { ...item.trust, perms: null } }}
				mode="review"
			/>
		);
		const allow = screen.getByRole('button', { name: 'Allow' }) as HTMLButtonElement;
		expect(allow.disabled).toBe(true);
		expect(screen.getByText(/couldn’t read what it asks for/)).toBeDefined();
		fireEvent.click(allow);
		expect(tauriCmd.pkgTrustGrant).not.toHaveBeenCalled();
	});

	it('triggers pkgTrustGrant on approval', async () => {
		const item = makeItem();
		const onApproved = vi.fn();
		const onOpenChange = vi.fn();
		(tauriCmd.pkgTrustGrant as any).mockResolvedValue();

		renderWithClient(
			<NgwaTrustSheet
				open={true}
				onOpenChange={onOpenChange}
				item={item}
				mode="review"
				onApproved={onApproved}
			/>
		);

		fireEvent.click(screen.getByRole('button', { name: 'Allow' }));

		await waitFor(() => {
			expect(tauriCmd.pkgTrustGrant).toHaveBeenCalledWith('pkg-test', '1.2.0');
			expect(onApproved).toHaveBeenCalled();
			expect(onOpenChange).toHaveBeenCalledWith(false);
		});
	});

	it('triggers pkgTrustRevoke when revoking granted trust', async () => {
		const item = makeItem({
			trust: {
				state: 'granted',
				signed: true,
				auto_trusted: false,
				review_pending: false,
				perms: null,
				last_granted_at_ms: 1000,
			},
		});
		const onDenied = vi.fn();
		const onOpenChange = vi.fn();
		(tauriCmd.pkgTrustRevoke as any).mockResolvedValue();

		renderWithClient(
			<NgwaTrustSheet
				open={true}
				onOpenChange={onOpenChange}
				item={item}
				mode="review"
				onDenied={onDenied}
			/>
		);

		fireEvent.click(screen.getByRole('button', { name: 'Take back access' }));

		await waitFor(() => {
			expect(tauriCmd.pkgTrustRevoke).toHaveBeenCalledWith('pkg-test');
			expect(onDenied).toHaveBeenCalled();
			expect(onOpenChange).toHaveBeenCalledWith(false);
		});
	});
});

describe('the approval sheet on a server that doesn’t check packages', () => {
	const REASON = 'trust evaluation is not available on this server: no trust store';
	const unavailableTrust = (perms: NgwaItem['trust']['perms']) =>
		({
			state: 'not_applicable',
			signed: false,
			auto_trusted: false,
			review_pending: false,
			perms,
			last_granted_at_ms: null,
			unavailable: REASON,
		}) as NgwaItem['trust'];

	it('says so, lists what it asks for, and Allow is off with the reason', () => {
		const item = makeItem({
			trust: unavailableTrust({
				shell_execute: ['git *'],
				fs_write_outside_sandbox: [],
				net: [],
				vault_keys: [],
			}),
		});
		renderWithClient(
			<NgwaTrustSheet open={true} onOpenChange={vi.fn()} item={item} mode="review" />
		);
		const note = document.body.querySelector('[data-trust-unavailable-note]') as HTMLElement;
		expect(note.textContent).toContain('Not available on this server');
		expect(note.textContent).toContain('doesn’t mean Test Package is unsigned');
		// Asked for, not granted.
		expect(screen.getByRole('heading', { name: 'It asks to' })).toBeDefined();
		expect(screen.queryByRole('heading', { name: 'It will be able to' })).toBeNull();
		expect(screen.getByText('git *')).toBeDefined();

		const grant = document.body.querySelector<HTMLButtonElement>(
			'[data-act="grant"]'
		) as HTMLButtonElement;
		expect(grant.disabled).toBe(true);
		expect(grant.title).toMatch(/Not available on this server/);
		fireEvent.click(grant);
		expect(tauriCmd.pkgTrustGrant).not.toHaveBeenCalled();
		expect(screen.queryByRole('button', { name: 'Take back access' })).toBeNull();
	});

	it('what it asks for couldn’t be read: unknown, never “nothing”', () => {
		const item = makeItem({ trust: unavailableTrust(null) });
		renderWithClient(
			<NgwaTrustSheet open={true} onOpenChange={vi.fn()} item={item} mode="review" />
		);
		expect(document.body.querySelector('[data-trust-unavailable-note]')?.textContent).toContain(
			'we don’t know what it asks for'
		);
		expect(document.body.textContent).not.toContain('does not ask');
		expect(document.body.querySelector<HTMLButtonElement>('[data-act="grant"]')?.disabled).toBe(
			true
		);
	});

	it('one that asks for nothing says so', () => {
		const item = makeItem({
			trust: unavailableTrust({
				shell_execute: [],
				fs_write_outside_sandbox: [],
				net: [],
				vault_keys: [],
			}),
		});
		renderWithClient(
			<NgwaTrustSheet open={true} onOpenChange={vi.fn()} item={item} mode="review" />
		);
		expect(document.body.textContent).toMatch(
			/It does not ask to run programs, to write files outside its own folder or to read your saved keys/
		);
		expect(document.body.querySelector<HTMLButtonElement>('[data-act="grant"]')?.disabled).toBe(
			true
		);
	});
});
