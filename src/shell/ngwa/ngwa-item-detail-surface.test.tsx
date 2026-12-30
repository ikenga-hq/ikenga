import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NgwaItemDetailSurface, primitiveFile } from './ngwa-item-detail-surface';
import type { NgwaItem } from '@ikenga/contract';
import * as tauriCmd from '@/lib/tauri-cmd';
import type { NgwaAct, NgwaItemActionSet } from '@/lib/ngwa/use-ngwa-actions';

vi.mock('@/lib/tauri-cmd', () => ({
	claudeConfigReadFile: vi.fn(),
	pkgSettingsGet: vi.fn(),
	pkgSettingsSet: vi.fn(),
	pkgTrustGrant: vi.fn(),
	pkgTrustRevoke: vi.fn(),
	// WP-31: the Flow tab reads `workflows[]` off the manifest. Default to a
	// manifest with none so the existing tab assertions are unaffected.
	pkgPreviewManifest: vi.fn().mockResolvedValue({ id: 'test-item', workflows: [] }),
}));

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

function makeItem(partial: Partial<NgwaItem>): NgwaItem {
	const id = partial.id ?? 'test-item';
	const name = partial.name ?? id;
	return {
		id,
		kind: 'app',
		name,
		display_name: partial.display_name ?? name,
		description: 'A test equipment package item',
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
			state: 'auto_trusted',
			signed: true,
			auto_trusted: true,
			review_pending: false,
			perms: {
				shell_execute: ['bun test'],
				fs_write_outside_sandbox: ['/tmp/artifacts'],
				net: ['api.example.com'],
				vault_keys: ['API_KEY'],
			},
			last_granted_at_ms: null,
		},
		placements: [
			{
				engine: 'claude',
				scope: { kind: 'personal' },
				path: '/home/.claude/pkgs/test-item',
				mechanism: 'symlink-dir',
				managed_by: 'pkg',
				status: 'active',
				format: 'md-yaml',
				present: true,
				link_target: null,
				in_store: true,
				overridden_by: null,
			},
		],
		usage: {
			source: 'transcript',
			window_start_ms: 0,
			count_7d: 12,
			count_30d: 45,
			tokens_30d: 125000,
			last_used_ms: Date.now() - 3600000,
		},
		requires: [
			{
				kind: 'skill',
				name: 'helper-skill',
				ref: null,
				source: 'registry',
				item_id: null,
			},
		],
		required_by: [],
		owner_pkg_id: null,
		install_path: '/home/.ikenga/pkgs/test-item',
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

function act(label: string, disabledReason?: string): NgwaAct {
	return { label, disabledReason, run: vi.fn() };
}

function stubActions(over: Partial<NgwaItemActionSet>): NgwaItemActionSet {
	const pick = { title: 'Move to', targets: [] };
	return {
		toggle: act('Turn off'),
		move: pick,
		copy: { ...pick, title: 'Copy to' },
		moveToProject: act('Move to this project'),
		moveToPersonal: act('Move to Every project'),
		update: act('Update', '1.0.0 is the newest version'),
		openFolder: act('Open folder'),
		remove: act('Remove…'),
		handToChi: act('Hand to Chi'),
		openView: null,
		openManifest: act('Open its description file'),
		revealInstallPath: act('Show its folder'),
		resetSettings: act('Reset its settings'),
		copyIyke: act('Copy its command'),
		iyke: 'iyke ngwa item test-item',
		briefChi: null,
		...over,
	};
}

describe('an item’s page', () => {
	it('a package has these sections', () => {
		const item = makeItem({ id: 'pkg-studio', kind: 'app', display_name: 'Ikenga Studio' });
		renderWithClient(<NgwaItemDetailSurface item={item} />);

		expect(screen.getByRole('tab', { name: 'Overview' })).toBeDefined();
		expect(screen.getByRole('tab', { name: 'Settings' })).toBeDefined();
		expect(screen.getByRole('tab', { name: 'Access' })).toBeDefined();
		expect(screen.getByRole('tab', { name: 'Files' })).toBeDefined();
		expect(screen.getByRole('tab', { name: 'Use' })).toBeDefined();
		expect(screen.getByRole('tab', { name: 'Versions' })).toBeDefined();
		expect(screen.getByText('Ikenga Studio')).toBeDefined();
		expect(screen.getByText(/^App · 1\.2\.0 · signed/)).toBeDefined();
	});

	it('a skill has these, and none that only a package has', () => {
		const item = makeItem({
			id: 'skill-groundwork',
			kind: 'skill',
			display_name: 'groundwork',
			name: 'groundwork',
		});
		renderWithClient(<NgwaItemDetailSurface item={item} />);

		expect(screen.getByRole('tab', { name: 'Overview' })).toBeDefined();
		expect(screen.getByRole('tab', { name: 'Text' })).toBeDefined();
		expect(screen.getByRole('tab', { name: 'Use' })).toBeDefined();
		expect(screen.getByRole('tab', { name: 'Works in' })).toBeDefined();
		expect(screen.queryByRole('tab', { name: 'Settings' })).toBeNull();
		expect(screen.queryByRole('tab', { name: 'Access' })).toBeNull();
	});

	it('switches tabs and displays tab content', async () => {
		const item = makeItem({ id: 'pkg-studio', kind: 'app', display_name: 'Studio App' });
		(tauriCmd.pkgSettingsGet as any).mockResolvedValue({
			pkg_id: 'pkg-studio',
			schema: [
				{
					key: 'api_url',
					type: 'string',
					label: 'API Server URL',
					default: 'http://localhost:8080',
				},
				{
					key: 'enable_debug',
					type: 'bool',
					label: 'Enable Debug',
					default: false,
				},
			],
			values: {
				api_url: 'http://localhost:8080',
				enable_debug: true,
			},
		});

		renderWithClient(<NgwaItemDetailSurface item={item} />);

		// Switch to Settings tab
		fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
		await waitFor(() => {
			expect(screen.getByText('API Server URL')).toBeDefined();
			expect(screen.getByText('Enable Debug')).toBeDefined();
		});

		// One set of values per package, in the app database: no scope switch and
		// no settings file to name or open.
		expect(screen.queryByRole('group', { name: 'Settings scope' })).toBeNull();
		expect(screen.queryByText(/pkg-settings/)).toBeNull();
		expect(screen.queryByRole('button', { name: /Open file|Download file/ })).toBeNull();

		// Switch to Permissions tab
		fireEvent.click(screen.getByRole('tab', { name: 'Access' }));
		const access = document.querySelector('[data-perms-declared]')?.textContent;
		expect(access).toContain('Run a program, with access to your files');
		expect(access).toContain('bun test');
		expect(access).toContain('Says it writes files outside its own folder');
		expect(access).toContain('/tmp/artifacts');

		// Switch to Activity tab
		fireEvent.click(screen.getByRole('tab', { name: 'Use' }));
		expect(screen.getByText('12 sessions')).toBeDefined();
		expect(screen.getByText('45 sessions')).toBeDefined();

		// Switch to Versions tab
		fireEvent.click(screen.getByRole('tab', { name: 'Versions' }));
		expect(screen.getByRole('heading', { name: 'Versions' })).toBeDefined();
		expect(screen.getByText('In use')).toBeDefined();
	});

	it('the Files tab names the folder and invents no files', () => {
		renderWithClient(<NgwaItemDetailSurface item={makeItem({ id: 'pkg-studio', kind: 'app' })} />);
		fireEvent.click(screen.getByRole('tab', { name: 'Files' }));
		expect(screen.getByText('/home/.ikenga/pkgs/test-item')).toBeDefined();
		expect(screen.queryByText('README.md')).toBeNull();
		expect(screen.queryByText('src/')).toBeNull();
	});

	describe('primitive file tab', () => {
		const path = '/home/u/.claude/skills/groundwork/SKILL.md';
		const skill = (over: Partial<NgwaItem> = {}) =>
			makeItem({
				id: 'skill:personal:groundwork',
				kind: 'skill',
				name: 'groundwork',
				placements: [{ ...makeItem({}).placements[0], path }],
				...over,
			});

		it('shows the text of the real file', async () => {
			vi.mocked(tauriCmd.claudeConfigReadFile).mockResolvedValue('---\nname: g\n---\nDo the thing.');
			renderWithClient(<NgwaItemDetailSurface item={skill()} />);
			fireEvent.click(screen.getByRole('tab', { name: 'Text' }));
			expect(await screen.findByText(/Do the thing\./)).toBeDefined();
			expect(tauriCmd.claudeConfigReadFile).toHaveBeenCalledWith(path);
			expect(screen.getByText(path)).toBeDefined();
		});

		it('says why when the file cannot be read', async () => {
			vi.mocked(tauriCmd.claudeConfigReadFile).mockRejectedValue('read failed: no such file');
			renderWithClient(<NgwaItemDetailSurface item={skill()} />);
			fireEvent.click(screen.getByRole('tab', { name: 'Text' }));
			expect((await screen.findByRole('alert')).textContent).toContain('read failed: no such file');
		});

		it('has no such tab for a hook, which is a key in a settings file', () => {
			renderWithClient(<NgwaItemDetailSurface item={makeItem({ kind: 'hook' })} />);
			expect(screen.queryByRole('tab', { name: 'Text' })).toBeNull();
		});

		it('finds SKILL.md from a folder, and falls back to the store copy', () => {
			const at = (p: string) => [{ ...makeItem({}).placements[0], path: p }];
			expect(primitiveFile(skill({ placements: at('/x/.claude/skills/g') }))).toBe(
				'/x/.claude/skills/g/SKILL.md'
			);
			expect(primitiveFile(skill({ placements: [], install_path: '/store/skills/g' }))).toBe(
				'/store/skills/g/SKILL.md'
			);
			expect(primitiveFile(skill({ placements: [], install_path: null }))).toBeNull();
			expect(primitiveFile(skill({ kind: 'agent', placements: at('/x/.claude/agents/a.md') }))).toBe(
				'/x/.claude/agents/a.md'
			);
		});
	});

	it('a package’s buttons: Open view, Turn off and ⋯; Remove and Hand to Chi sit beside it', () => {
		const item = makeItem({ id: 'pkg-studio', kind: 'app' });
		const actions = stubActions({ openView: act('Open view') });
		renderWithClient(<NgwaItemDetailSurface item={item} actions={actions} />);

		const header = document.querySelector<HTMLElement>('[data-idacts]') as HTMLElement;
		const labels = Array.from(header.querySelectorAll('button')).map(
			(b) => b.getAttribute('aria-label') ?? b.textContent?.trim()
		);
		expect(labels).toEqual(['Open view', 'Turn off', 'More']);

		fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
		expect(actions.toggle.run).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByRole('button', { name: 'Open view' }));
		expect(actions.openView?.run).toHaveBeenCalledTimes(1);
		const about = screen.getByRole('complementary', { name: 'About it' });
		fireEvent.click(within(about).getByRole('button', { name: 'Remove…' }));
		expect(actions.remove.run).toHaveBeenCalledTimes(1);
		fireEvent.click(within(about).getByRole('button', { name: 'Hand to Chi' }));
		expect(actions.handToChi.run).toHaveBeenCalledTimes(1);
	});

	it('a package with no views has no Open view; one that is off can be turned on', () => {
		const item = makeItem({ id: 'pkg-x', kind: 'tool', state: 'disabled' });
		renderWithClient(
			<NgwaItemDetailSurface item={item} actions={stubActions({ toggle: act('Turn on') })} />
		);
		expect(screen.queryByRole('button', { name: /Open view/ })).toBeNull();
		expect(screen.getByRole('button', { name: 'Turn on' })).toBeTruthy();
	});

	it('the ⋯ menu lists the rest, Reset as danger, and runs the picked one', () => {
		const item = makeItem({ id: 'pkg-studio', kind: 'app' });
		const actions = stubActions({});
		renderWithClient(<NgwaItemDetailSurface item={item} actions={actions} />);
		fireEvent.click(screen.getByRole('button', { name: 'More' }));
		const menu = screen.getByRole('menu', { name: 'More' });
		const items = Array.from(menu.querySelectorAll('[role="menuitem"]'));
		expect(items.map((b) => b.textContent)).toEqual([
			'Open its description file',
			'Show its folder',
			'Reset its settings',
			'Copy its command',
		]);
		expect(items[2].className).toContain('danger');
		fireEvent.click(items[1]);
		expect(actions.revealInstallPath.run).toHaveBeenCalledTimes(1);
		expect(screen.queryByRole('menu')).toBeNull();
	});

	it('a skill’s buttons: Hand to Chi and ⋯, which holds Turn off', () => {
		const item = makeItem({ id: 'skill:personal:groundwork', kind: 'skill', name: 'groundwork' });
		const actions = stubActions({ briefChi: act('Hand to Chi') });
		renderWithClient(<NgwaItemDetailSurface item={item} actions={actions} />);
		const header = document.querySelector<HTMLElement>('[data-idacts]') as HTMLElement;
		const labels = Array.from(header.querySelectorAll('button')).map(
			(b) => b.getAttribute('aria-label') ?? b.textContent?.trim()
		);
		expect(labels).toEqual(['Hand to Chi', 'More']);
		fireEvent.click(within(header).getByRole('button', { name: 'Hand to Chi' }));
		expect(actions.briefChi?.run).toHaveBeenCalledTimes(1);
		fireEvent.click(within(header).getByRole('button', { name: 'More' }));
		fireEvent.click(screen.getByRole('menuitem', { name: 'Turn off' }));
		expect(actions.toggle.run).toHaveBeenCalledTimes(1);
	});

	it('Versions updates through the same Update as everywhere else', () => {
		const item = makeItem({
			id: 'pkg-studio',
			kind: 'app',
			state: 'update',
			latest_version: '1.3.0',
		});
		const actions = stubActions({ update: act('Update to 1.3.0') });
		renderWithClient(<NgwaItemDetailSurface item={item} actions={actions} tab="versions" />);
		fireEvent.click(screen.getByRole('button', { name: 'Update to 1.3.0' }));
		expect(actions.update.run).toHaveBeenCalledTimes(1);
	});

	describe('taking back access', () => {
		it('asks first; cancel changes nothing, and saying yes takes it back', async () => {
			vi.mocked(tauriCmd.pkgTrustRevoke).mockResolvedValue(undefined as never);
			renderWithClient(
				<NgwaItemDetailSurface item={makeItem({ id: 'pkg-studio' })} tab="permissions" />
			);
			fireEvent.click(screen.getByRole('button', { name: 'Take back access…' }));
			fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
			await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
			expect(tauriCmd.pkgTrustRevoke).not.toHaveBeenCalled();
			fireEvent.click(screen.getByRole('button', { name: 'Take back access…' }));
			fireEvent.click(
				within(screen.getByRole('dialog')).getByRole('button', { name: 'Take back access' })
			);
			await waitFor(() => expect(tauriCmd.pkgTrustRevoke).toHaveBeenCalledWith('pkg-studio'));
		});
	});

	describe('its settings', () => {
		const field = (over: object) => ({
			pkg_id: 'test-item',
			schema: [{ key: 'columns', type: 'number', label: 'Columns', default: 4, ...over }],
			values: {},
		});
		it('saves a number as a number when you leave the field, and never a wrong one', async () => {
			vi.mocked(tauriCmd.pkgSettingsGet).mockResolvedValue(field({}) as never);
			vi.mocked(tauriCmd.pkgSettingsSet).mockResolvedValue(undefined as never);
			renderWithClient(<NgwaItemDetailSurface item={makeItem({})} tab="settings" />);
			const input = await screen.findByLabelText<HTMLInputElement>('Columns');
			expect(input.value).toBe('4');
			fireEvent.change(input, { target: { value: 'six' } });
			fireEvent.blur(input);
			expect(screen.getByText('This has to be a number.')).toBeDefined();
			expect(tauriCmd.pkgSettingsSet).not.toHaveBeenCalled();
			fireEvent.change(input, { target: { value: '6' } });
			expect(tauriCmd.pkgSettingsSet).not.toHaveBeenCalled();
			fireEvent.blur(input);
			await waitFor(() =>
				expect(tauriCmd.pkgSettingsSet).toHaveBeenCalledWith('test-item', 'columns', 6)
			);
		});

		it('a failed save says so', async () => {
			vi.mocked(tauriCmd.pkgSettingsGet).mockResolvedValue(
				field({ key: 'on', type: 'bool', label: 'On', default: false }) as never
			);
			vi.mocked(tauriCmd.pkgSettingsSet).mockRejectedValue(new Error('disk full'));
			renderWithClient(<NgwaItemDetailSurface item={makeItem({})} tab="settings" />);
			fireEvent.click(await screen.findByRole('switch', { name: 'On' }));
			expect(await screen.findByText('Not saved: disk full')).toBeDefined();
		});
	});

	it('mounts the flow renderer behind a Workflow section for a pkg declaring workflows[]', async () => {
		vi.mocked(tauriCmd.pkgPreviewManifest).mockResolvedValueOnce({
			id: 'com.ikenga.studio',
			name: 'Studio',
			version: '1.2.0',
			ikenga_api: '5',
			workflows: [
				{
					id: 'nightly',
					title: 'Nightly Build',
					steps: [
						{
							id: 'build',
							title: 'Build Artifacts',
							handler: '/iyke/pkg/com.ikenga.studio/build',
							inputs: {},
							produces: [],
							depends_on: [],
						},
						{
							id: 'publish',
							title: 'Publish Artifacts',
							handler: '/iyke/pkg/com.ikenga.studio/publish',
							inputs: {},
							produces: [],
							depends_on: ['build'],
						},
					],
				},
			],
		} as never);

		const item = makeItem({
			id: 'com.ikenga.studio',
			kind: 'app',
			install_path: '/home/.ikenga/pkgs/studio',
		});
		renderWithClient(<NgwaItemDetailSurface item={item} />);

		// The tab appears once the manifest resolves…
		const flowTab = await waitFor(() => screen.getByRole('tab', { name: 'Workflow' }));
		fireEvent.click(flowTab);

		// …and the renderer is mounted with the graph `graph.ts` built.
		await waitFor(() => expect(screen.getByTestId('ngwa-flow-tab')).toBeDefined());
		// The graph title shows both as the group head and in the renderer.
		expect(screen.getAllByText('Nightly Build').length).toBeGreaterThan(0);
		expect(screen.getByText('Build Artifacts')).toBeDefined();
		expect(screen.getByText('Publish Artifacts')).toBeDefined();
	});

	it('offers no Workflow section when the manifest declares no workflows[]', async () => {
		const item = makeItem({ id: 'pkg-plain', kind: 'app' });
		renderWithClient(<NgwaItemDetailSurface item={item} />);

		await waitFor(() => expect(screen.getByRole('tab', { name: 'Overview' })).toBeDefined());
		expect(screen.queryByRole('tab', { name: 'Workflow' })).toBeNull();
	});
});

describe('an item’s access on a server that doesn’t check it', () => {
	it('says so: no claim that it is unsigned, and nothing to allow or take back', () => {
		const REASON = 'trust evaluation is not available on this server: no trust store';
		const item = makeItem({
			id: 'com.x.app',
			name: 'com.x.app',
			trust: {
				state: 'not_applicable',
				signed: false,
				auto_trusted: false,
				review_pending: false,
				perms: null,
				last_granted_at_ms: null,
				unavailable: REASON,
			} as NgwaItem['trust'],
		});
		const { container } = renderWithClient(<NgwaItemDetailSurface item={item} />);
		fireEvent.click(screen.getByRole('tab', { name: 'Access' }));
		const note = container.querySelector('[data-trust-unavailable]') as HTMLElement;
		expect(note.textContent).toContain('Not available on this server');
		expect(note.textContent).toContain('That doesn’t mean com.x.app is unsigned');
		// Nowhere else is it called unsigned.
		expect(container.textContent?.match(/unsigned/gi)).toHaveLength(1);
		expect(screen.queryByRole('button', { name: /^Allow|Take back access/ })).toBeNull();
		// No manifest perms: unknown, never "none requested".
		expect(note.textContent).toContain('we don’t know what it asks for');
		expect(container.querySelector('[data-perms-declared]')).toBeNull();
		expect(container.querySelector('[data-perms-none]')).toBeNull();
	});

	it('shows what it asks for, as asked and not as allowed', () => {
		const REASON = 'trust evaluation is not available on this server: no trust store';
		const item = makeItem({
			id: 'com.x.app',
			name: 'com.x.app',
			trust: {
				state: 'not_applicable',
				signed: false,
				auto_trusted: false,
				review_pending: false,
				perms: {
					shell_execute: ['git *'],
					fs_write_outside_sandbox: ['$home/out/**'],
					net: [],
					vault_keys: [],
				},
				last_granted_at_ms: null,
				unavailable: REASON,
			} as NgwaItem['trust'],
		});
		const { container } = renderWithClient(<NgwaItemDetailSurface item={item} />);
		fireEvent.click(screen.getByRole('tab', { name: 'Access' }));
		expect(screen.getByRole('heading', { name: 'What it asks for' })).toBeDefined();
		expect(screen.queryByRole('heading', { name: 'What it can do' })).toBeNull();
		const list = container.querySelector('[data-perms-declared]') as HTMLElement;
		expect(list.textContent).toContain('git *');
		expect(list.textContent).toContain('$home/out/**');
		expect(screen.queryByRole('button', { name: /^Allow|Take back access/ })).toBeNull();
	});
});
