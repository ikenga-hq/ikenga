// The restore window: everything that would change is said before the last button, and what
// was chosen is what is asked for.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ImportPreview } from '@/lib/tauri-cmd';

const h = vi.hoisted(() => ({ backupImport: vi.fn(), restart: vi.fn() }));

vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	backupImport: h.backupImport,
	backupList: async () => [
		{
			path: 'C:\\b\\before-restore-2026-12-20-101500.ikbak',
			created_at: '2026-12-20T10:15:00Z',
			size_bytes: 2048,
			schema_version: 7,
			has_secrets: false,
			pkg_count: 1,
			path_mode: 'tokenized',
		},
	],
	secretsIndexNames: async () => ['STRIPE'],
}));
vi.mock('@/lib/pkgs/use-derived', () => ({ usePkgsDerived: () => ({ installed: [] }) }));
vi.mock('@/lib/quit/quit', () => ({ restart: h.restart }));

import { RestoreWizard } from './restore-wizard';

function preview(over: Partial<ImportPreview> = {}): ImportPreview {
	return {
		manifest: {
			format_version: 3,
			schema_version: 7,
			created_at: '2026-12-20T10:15:00Z',
			hostname: 'unknown',
			username: 'ada',
			path_mode: 'tokenized',
			home_dir: 'C:\\Users\\Ada',
			has_secrets: false,
			pkg_count: 0,
			path_warnings: [],
		},
		size_bytes: 2048,
		schema_action: { kind: 'match' },
		pkgs: [],
		to_home: 'C:\\Users\\Bo',
		other_home: true,
		settings: {
			source: 'file',
			changes: [
				{ field: 'appearance.mode', from: 'dark', to: 'light' },
				{ field: 'engines.claudeTerminalsAsk', from: true, to: false },
			],
			kept: [{ field: 'engines.defaultShellId', what: 'nu' }],
			problem: null,
		},
		allows: [],
		...over,
	};
}

const done = {
	staged_at: '',
	requires_restart: true,
	secrets_staged: false,
	settings_restored: true,
	settings_aside: 'C:\\Users\\Bo\\.ikenga\\settings.before-restore-x.json',
	safety_copy: 'C:\\b\\before-restore-x.ikbak',
};

/** Answer looks with `look`, and the restore itself with `end`. */
function answer(look: (args: { moveHome?: boolean }) => unknown, end: () => unknown = () => done) {
	h.backupImport.mockImplementation(async (_: string, o: { dryRun: boolean }) =>
		o.dryRun ? look(o as never) : end()
	);
}

async function openAtWhatComesBack() {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<RestoreWizard open onOpenChange={() => {}} />
		</QueryClientProvider>
	);
	fireEvent.click(await screen.findByRole('button', { name: /Use the backup of/ }));
	await screen.findByText(/^Made /);
}

const go = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const asked = () => h.backupImport.mock.calls.at(-1)?.[1];

beforeEach(() => {
	h.backupImport.mockReset();
	h.restart.mockReset();
});
afterEach(cleanup);

describe('RestoreWizard', () => {
	it('says what changes, the less careful first, and what stays', async () => {
		answer(() => preview());
		await openAtWhatComesBack();
		const settings = screen.getByRole('region', { name: 'Bring back the settings' });
		expect(
			within(settings)
				.getAllByRole('heading', { level: 4 })
				.map((x) => x.textContent)
		).toEqual([
			'Ikenga is less careful with these',
			'The others',
			'Not on this computer, so your choice stays',
		]);
		expect(settings.textContent).toContain('Claude terminals: Asks first → Works without asking');
		expect(settings.textContent).toContain('Dark or light: Dark → Light');
		expect(settings.textContent).toContain('Shell: nu');
	});

	it('asks for what was chosen, and says where today’s things are', async () => {
		answer(() => preview());
		await openAtWhatComesBack();
		go('Continue');
		expect(screen.getByText(/makes a backup of what is here now/)).toBeTruthy();
		go('Restore and replace');
		await screen.findByText(/It comes back when Ikenga starts again/);
		expect(asked()).toMatchObject({ dryRun: false, moveHome: true, restoreSettings: true });
		expect(screen.getByText(/before-restore-x\.ikbak/)).toBeTruthy();
		expect(screen.getByText(/settings\.before-restore-x\.json/)).toBeTruthy();
		expect(h.restart).not.toHaveBeenCalled();
	});

	it('looks again when the folders are to stay, and leaves the settings if told to', async () => {
		answer(({ moveHome }) =>
			preview(
				moveHome ? {} : { settings: { source: 'file', changes: [], kept: [], problem: null } }
			)
		);
		await openAtWhatComesBack();
		fireEvent.click(screen.getByRole('switch', { name: 'Use your home folder here' }));
		expect(await screen.findByText('They are the same as yours.')).toBeTruthy();
		fireEvent.click(screen.getByRole('switch', { name: 'Bring back the settings' }));
		go('Continue');
		go('Restore and replace');
		await screen.findByText(/It comes back when/);
		expect(asked()).toMatchObject({ dryRun: false, moveHome: false, restoreSettings: false });
	});

	it('offers what an older backup remembers without taking it', async () => {
		const older = preview();
		older.manifest.home_dir = null;
		answer(() => ({
			...older,
			other_home: false,
			settings: { ...older.settings, source: 'older' },
		}));
		await openAtWhatComesBack();
		expect(
			screen.getByRole('switch', { name: 'Bring back the settings' }).getAttribute('aria-checked')
		).toBe('false');
		expect(screen.getByText(/doesn’t say which home folder/)).toBeTruthy();
		expect(screen.queryByRole('switch', { name: 'Use your home folder here' })).toBeNull();
		go('Continue');
		go('Restore and replace');
		await screen.findByText(/It comes back when/);
		// Nothing is guessed about a home folder that isn't named.
		expect(asked()).toMatchObject({ moveHome: undefined, restoreSettings: false });
	});

	it('names what is allowed in the database, whatever becomes of the settings', async () => {
		answer(() =>
			preview({ settings: null, allows: [{ kind: 'answers' }, { kind: 'package', id: 'com.x' }] })
		);
		await openAtWhatComesBack();
		expect(screen.getByText(/answered from Ikenga/)).toBeTruthy();
		expect(screen.getByText(/com\.x/)).toBeTruthy();
		expect(screen.getByText(/has no settings in it/)).toBeTruthy();
	});

	it('stops at a newer backup, and leaves settings it can’t read', async () => {
		answer(() => preview({ schema_action: { kind: 'newer_than_app', backup: 9, app: 7 } }));
		await openAtWhatComesBack();
		expect(screen.getByRole('alert').textContent).toContain('from a newer Ikenga');
		expect(screen.getByRole('button', { name: 'Continue' }).hasAttribute('disabled')).toBe(true);
		cleanup();

		answer(() =>
			preview({ settings: { source: 'file', changes: [], kept: [], problem: 'version 99' } })
		);
		await openAtWhatComesBack();
		expect(screen.getByText(/can’t be read, so yours stay/)).toBeTruthy();
		go('Continue');
		go('Restore and replace');
		await screen.findByText(/It comes back when/);
		expect(asked()).toMatchObject({ restoreSettings: false });
	});

	it('says when it didn’t work, and stays where one can try again', async () => {
		answer(
			() => preview(),
			() => Promise.reject('no room on the disk')
		);
		await openAtWhatComesBack();
		go('Continue');
		go('Restore and replace');
		await waitFor(() => expect(screen.getByText('no room on the disk')).toBeTruthy());
		expect(screen.getByText(/Nothing was changed/)).toBeTruthy();
		expect(
			screen.getByRole('button', { name: 'Restore and replace' }).hasAttribute('disabled')
		).toBe(false);
	});
});
