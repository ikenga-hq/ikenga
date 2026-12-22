// Things from git and npx in the Store: their rows, the panel and install
// sheet, Add from URL in every state, and their updates.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { buildStoreCatalog, mergeCatalogIntoStore } from '@/lib/ngwa/enrichment';
import type { PrimitiveInstallOutcome } from '@/lib/ngwa/use-store-install';
import type { PrimitiveCatalogEntry } from '@/lib/registry/primitives';
import type { RegistryEntry } from '@/lib/registry/use-registry';
import type { ClaudeStoreEntry, ResolvedSource } from '@/lib/tauri-cmd';
import { NgwaStoreSurface, type NgwaStoreSurfaceProps } from './ngwa-store-surface';
import { isNpxSpec, nameFromSource, normalizeSource, urlKindBlock } from './ngwa-store-primitives';

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

const SHA = '9c41e07a1b2c3d4e5f60718293a4b5c6d7e8f901';
const NEW_SHA = '8b77f2d00112233445566778899aabbccddeeff0';
const HASH = `sha256-${'ab'.repeat(32)}`;

const cat = (name: string, over: Partial<PrimitiveCatalogEntry> = {}): PrimitiveCatalogEntry => ({
	kind: 'skill',
	name,
	version: '0.1.0',
	description: `${name} does things`,
	source: 'npx',
	url: `royalti-io/${name}`,
	publisher: 'royalti-io',
	...over,
});
const vaultEntry = (name: string, over: Partial<ClaudeStoreEntry> = {}): ClaudeStoreEntry => ({
	kind: 'skill',
	name,
	storePath: `/vault/skills/${name}`,
	description: null,
	modifiedMs: 0,
	enabledIn: ['workspace'],
	...over,
});

const CATALOG: PrimitiveCatalogEntry[] = [
	cat('groundwork'),
	cat('ikenga-artifact-builder', {
		requires: [
			{ kind: 'skill', name: 'design-language' },
			{ kind: 'skill', name: 'frontend-design', source: 'npx', ref: 'main' },
			{ kind: 'skill', name: 'impeccable' },
		],
	}),
	cat('design-language'),
	cat('impeccable'),
	cat('scrollytelling', { ref: SHA, hash: HASH }),
	cat('subagent-model-floor', {
		kind: 'hook',
		source: 'git',
		url: 'https://github.com/royalti-io/claude-hooks',
	}),
];
// impeccable sits in the vault (satisfied); scrollytelling is a catalog
// install behind its (moved) pin → the Updates strip.
const VAULT: ClaudeStoreEntry[] = [
	vaultEntry('impeccable', { enabledIn: ['project:other'] }),
	vaultEntry('scrollytelling', { version: '3e1a9c0ffff', fromCatalog: true }),
];
const REGISTRY = buildStoreCatalog(
	[],
	[
		{ name: '@ikenga/skill-groundwork', latest: '0.7.6', kind: 'skill' } as RegistryEntry,
		{ name: '@ikenga/pkg-tasks', latest: '0.8.3', kind: 'app' } as RegistryEntry,
	]
);

const OUTCOME: PrimitiveInstallOutcome = {
	scope: 'project:p1',
	placed: [
		{ kind: 'skill', name: 'ikenga-artifact-builder' },
		{ kind: 'skill', name: 'frontend-design' },
	],
	alsoEnabled: [{ kind: 'skill', name: 'impeccable' }],
	leftInPlace: [],
};

function renderStore(props: Partial<NgwaStoreSurfaceProps> = {}) {
	const { registry, primitives } = mergeCatalogIntoStore(REGISTRY, CATALOG, VAULT);
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const all: NgwaStoreSurfaceProps = {
		catalog: registry,
		primitives,
		catalogEntries: CATALOG,
		vault: VAULT,
		catalogStatus: 'verified',
		activeProjectName: 'royalti-co',
		onInstallPrimitive: vi.fn().mockResolvedValue(OUTCOME),
		onUpdatePrimitive: vi.fn().mockResolvedValue(undefined),
		onResolveSource: vi.fn(),
		onInstallResolved: vi.fn(),
		onOpenInstalled: vi.fn(),
		...props,
	};
	const ui: ReactElement = (
		<QueryClientProvider client={client}>
			<NgwaStoreSurface {...all} />
		</QueryClientProvider>
	);
	render(ui);
	return all;
}

const panel = () => document.querySelector('[data-storesheet]') as HTMLElement;
const row = (id: string) => document.querySelector(`li[data-id="${id}"]`) as HTMLElement;
const pick = (id: string) => fireEvent.click(row(id).querySelector('[data-row]') as HTMLElement);
const ids = () =>
	[...document.querySelectorAll('[data-slist] li[data-id]')].map((r) => r.getAttribute('data-id'));
/** Press Install in the panel; the sheet that asks. */
function askInstall() {
	fireEvent.click(panel().querySelector('[data-open-install]') as HTMLElement);
	return screen.getByRole('dialog');
}
const allow = (s: HTMLElement) => s.querySelector('[data-install]') as HTMLButtonElement;

describe('things from git and npx in the Store', () => {
	it('are listed by kind beside the packages, saying where they come from', () => {
		renderStore();
		expect(ids()).toEqual([
			'cat:skill:scrollytelling', // it has an update
			'@ikenga/pkg-tasks',
			'@ikenga/skill-groundwork',
			'cat:skill:ikenga-artifact-builder',
			'cat:skill:design-language',
			'cat:skill:impeccable',
			'cat:hook:subagent-model-floor',
		]);
		expect(row('cat:skill:ikenga-artifact-builder').textContent).toContain('npx, unsigned');
		expect(row('cat:hook:subagent-model-floor').textContent).toContain('Git, unsigned');
	});

	it('one that is also a package is listed once, as the package', () => {
		renderStore();
		expect(row('cat:skill:groundwork')).toBeNull();
		expect(row('@ikenga/skill-groundwork')).not.toBeNull();
	});

	it('the sidebar’s Comes from and kind narrow the list', () => {
		const shown = (filter: NgwaStoreSurfaceProps['filter']) => {
			renderStore({ filter });
			const out = ids();
			cleanup();
			return out;
		};
		expect(shown({ from: 'git' })).toEqual(['cat:hook:subagent-model-floor']);
		expect(shown({ from: 'registry' })).toHaveLength(2);
		expect(shown({ from: 'npx' })).toHaveLength(4);
		expect(shown({ from: 'git', group: 'skills' })).toEqual([]);
		expect(shown({})).toHaveLength(7);
	});

	it('when their list fails its check they are not listed, and it says why', () => {
		renderStore({
			primitives: [],
			catalogStatus: 'error',
			catalogError: 'primitives.json signature did not verify',
		});
		const notice = document.querySelector('[data-catalog-unavailable]') as HTMLElement;
		expect(notice.textContent).toContain('signature did not verify');
		expect(notice.textContent).toContain('A list that fails its check is never shown');
		// The packages are another list, and still there.
		expect(ids()).toHaveLength(2);
	});
});

describe('installing one of them', () => {
	it('shows what comes with it, names what isn’t in the list, then says what went where', async () => {
		const props = renderStore();
		pick('cat:skill:ikenga-artifact-builder');
		const dep = (name: string) => panel().querySelector(`[data-dep="${name}"]`) as HTMLElement;
		expect(dep('design-language').getAttribute('data-res')).toBe('catalog');
		expect(dep('design-language').textContent).toContain('in the Store');
		expect(dep('frontend-design').getAttribute('data-res')).toBe('pinned');
		expect(dep('frontend-design').textContent).toContain('not in the Store');
		expect(dep('impeccable').getAttribute('data-res')).toBe('satisfied');
		expect(dep('impeccable').textContent).toContain('already installed');

		// Signed list, unsigned files, no exact version: each is said.
		const trust = panel().querySelector('[data-pinned-version]')?.textContent;
		expect(trust).toContain('Ikenga signed the list that names it');
		expect(trust).toContain('The files come from npx and nobody signed them');
		expect(trust).toContain('you get whatever is there today');
		expect(panel().querySelector('[data-updates-policy]')?.textContent).toContain(
			'It follows its source by itself'
		);

		const s = askInstall();
		expect(within(s).queryAllByRole('checkbox')).toHaveLength(0);
		const asks = s.querySelector('[data-consent="dep:frontend-design"]')?.textContent;
		expect(asks).toContain('Bring along frontend-design');
		expect(asks).toContain('npx @ main');
		expect(asks).toContain('nobody has checked it');
		expect(allow(s).disabled).toBe(false);

		await act(async () => {
			fireEvent.click(allow(s));
		});
		expect(props.onInstallPrimitive).toHaveBeenCalledWith(
			expect.objectContaining({ name: 'ikenga-artifact-builder' }),
			'project',
			expect.any(Function)
		);
		await waitFor(() =>
			expect(panel().querySelector('[data-install-done]')?.textContent).toBe(
				'ikenga-artifact-builder is ready in royalti-co, with 2 more'
			)
		);
		expect(panel().querySelector('[data-also-enabled="impeccable"]')?.textContent).toContain(
			'was installed, now also on in royalti-co'
		);
		fireEvent.click(within(panel()).getByRole('button', { name: 'Show it in Installed' }));
		expect(props.onOpenInstalled).toHaveBeenCalledWith('ikenga-artifact-builder');
	});

	it('one with an exact version names it, and only moves when the list does', () => {
		renderStore();
		pick('cat:skill:scrollytelling');
		expect(panel().querySelector('[data-pinned-version]')?.textContent).toContain('9c41e07');
		expect(panel().querySelector('[data-updates-policy]')?.textContent).toContain(
			'only when the Store’s list does'
		);
	});

	it('a hook runs by itself, and the sheet says so', () => {
		renderStore();
		pick('cat:hook:subagent-model-floor');
		const s = askInstall();
		expect(s.textContent).toContain('Run on this computer by itself');
		expect(allow(s).textContent).toBe('Allow and install');
		expect(allow(s).disabled).toBe(false);
		expect(s.querySelector('[data-install-blocked]')).toBeNull();
	});

	it('files that aren’t what the list named: nothing installed, and Check the list again', async () => {
		const recheck = vi.fn();
		renderStore({
			onInstallPrimitive: vi
				.fn()
				.mockRejectedValue(new Error('pin mismatch: expected 9c41e07, got 8b77f2d')),
			onRecheckCatalog: recheck,
		});
		pick('cat:skill:design-language');
		const s = askInstall();
		await act(async () => {
			fireEvent.click(allow(s));
		});
		const err = await waitFor(() => {
			const e = panel().querySelector('[data-install-error]');
			if (!e) throw new Error('no error state yet');
			return e as HTMLElement;
		});
		expect(err.textContent).toContain('The files changed since they were listed');
		expect(err.textContent).toContain('pin mismatch: expected 9c41e07, got 8b77f2d');
		expect(err.textContent).toContain('Nothing was installed');
		fireEvent.click(within(panel()).getByRole('button', { name: 'Check the list again' }));
		expect(recheck).toHaveBeenCalled();
	});
});

describe('updating one of them', () => {
	it('sits with the other updates and moves to the version the list names', async () => {
		const props = renderStore();
		const updates = document.querySelector('[data-group="updates"]') as HTMLElement;
		expect(updates.querySelector('[data-id="cat:skill:scrollytelling"]')?.textContent).toContain(
			'3e1a9c0 to 9c41e07'
		);
		fireEvent.click(screen.getByRole('button', { name: 'Update all 1' }));
		const dialog = screen.getByRole('dialog');
		expect(
			dialog.querySelector('[data-primitive-update="scrollytelling"]')?.textContent
		).toContain('3e1a9c0 to 9c41e07');
		expect(props.onUpdatePrimitive).not.toHaveBeenCalled();
		await act(async () => {
			fireEvent.click(within(dialog).getByRole('button', { name: 'Update all 1' }));
		});
		expect(props.onUpdatePrimitive).toHaveBeenCalledWith(
			expect.objectContaining({ name: 'scrollytelling' })
		);
	});
});

// ── Add from URL ────────────────────────────────────────────────────────────

const RESOLVED: ResolvedSource = {
	kind: 'skill',
	name: 'liner-notes',
	inferredFrom: 'SKILL.md at the repo root',
	source: 'git',
	url: 'https://github.com/kolanut-labs/liner-notes',
	ref: null,
	sha: SHA,
	hash: HASH,
	files: ['SKILL.md', 'templates/', 'examples/', 'README.md'],
	requires: [
		{ kind: 'skill', name: 'ikenga-artifact-builder' },
		{ kind: 'skill', name: 'credits-parse', source: 'git', ref: 'v2' },
		{ kind: 'skill', name: 'impeccable' },
	],
	description: null,
	trust: 'unsigned',
};

function openAddUrl() {
	fireEvent.click(document.querySelector('[data-addurl]') as HTMLElement);
	return panel();
}
const urlState = () => panel().querySelector('[data-addurl-sheet]')?.getAttribute('data-state');
const sourceInput = () => screen.getByLabelText(/^Git address or npx name/) as HTMLInputElement;
const nameInput = () => document.querySelector('[data-urlname]') as HTMLInputElement;
const refInput = () => document.querySelector('[data-urlref]') as HTMLInputElement;
const kindInput = () => document.querySelector('[data-urlkind]') as HTMLSelectElement;
const kindOption = (k: string) =>
	kindInput().querySelector(`option[value="${k}"]`) as HTMLOptionElement;
const lookUp = () => panel().querySelector('[data-resolve]') as HTMLButtonElement;
/** Choose where it works, then install. */
async function installFound() {
	const s = askInstall();
	await act(async () => {
		fireEvent.click(allow(s));
	});
}

describe('Add from URL', () => {
	it('helpers: npx vs git, name derivation, kind rules', () => {
		expect(isNpxSpec('kolanut-labs/liner-notes')).toBe(true);
		expect(isNpxSpec('npx skills add kolanut-labs/liner-notes')).toBe(true);
		expect(normalizeSource('npx skills add a/b')).toBe('a/b');
		expect(isNpxSpec('https://github.com/a/b')).toBe(false);
		expect(isNpxSpec('git@github.com:a/b.git')).toBe(false);
		expect(nameFromSource('https://github.com/a/liner-notes.git')).toBe('liner-notes');
		expect(nameFromSource('git@github.com:a/b.git')).toBe('b');
		expect(urlKindBlock('hook', false)).toBeNull();
		expect(urlKindBlock('mcp', false)).toBeNull();
		expect(urlKindBlock('agent', true)).toMatch(/npx can only bring skills/);
		expect(urlKindBlock('skill', true)).toBeNull();
	});

	it('waits for an address; how it is fetched and its name follow the address', () => {
		renderStore();
		const btn = document.querySelector('[data-addurl]') as HTMLElement;
		const s = openAddUrl();
		expect(btn.getAttribute('aria-expanded')).toBe('true');
		expect(within(s).getByRole('heading', { name: 'Add from URL' })).toBeDefined();
		expect(document.activeElement).toBe(sourceInput());
		expect(s.textContent).toContain('Nothing is installed yet.');
		expect(lookUp().disabled).toBe(true);

		fireEvent.change(sourceInput(), {
			target: { value: 'https://github.com/kolanut-labs/liner-notes' },
		});
		expect(lookUp().disabled).toBe(false);
		expect(s.querySelector('[data-route]')?.textContent).toContain('with git');
		expect(nameInput().value).toBe('liner-notes');
		expect(refInput()).not.toBeNull();
		for (const k of ['skill', 'agent', 'command', 'hook', 'mcp'])
			expect(kindOption(k).disabled).toBe(false);
	});

	it('an npx name can only bring a skill, and has no branch to choose', () => {
		renderStore();
		const s = openAddUrl();
		fireEvent.change(kindInput(), { target: { value: 'agent' } });
		fireEvent.change(sourceInput(), { target: { value: 'kolanut-labs/liner-notes' } });
		expect(s.querySelector('[data-route]')?.textContent).toContain('npx');
		// What was chosen before npx ruled it out goes back to "Work it out".
		expect(kindInput().value).toBe('infer');
		for (const k of ['agent', 'command', 'hook', 'mcp'])
			expect(kindOption(k).disabled).toBe(true);
		expect(s.textContent).toContain('npx can only bring skills. Use a git address');
		expect(kindOption('skill').disabled).toBe(false);
		expect(refInput()).toBeNull();
	});

	it('a search that finds nothing offers it, with what you searched for', () => {
		renderStore({ filter: { search: 'kolanut-labs/liner-notes' } });
		const empty = document.querySelector('[data-store-empty]') as HTMLElement;
		expect(empty.textContent).toContain('matches “kolanut-labs/liner-notes”');
		fireEvent.click(within(empty).getByRole('button', { name: 'Add from URL' }));
		expect(sourceInput().value).toBe('kolanut-labs/liner-notes');
		expect(nameInput().value).toBe('liner-notes');
	});

	it('looks it up, shows what it found, installs exactly that and says where it went', async () => {
		let finishResolve: (r: ResolvedSource) => void = () => {};
		let finishInstall: (o: PrimitiveInstallOutcome) => void = () => {};
		let stage: (s: 'fetch' | 'place') => void = () => {};
		const props = renderStore({
			onResolveSource: vi.fn(
				() =>
					new Promise<ResolvedSource>((res) => {
						finishResolve = res;
					})
			),
			onInstallResolved: vi.fn(
				(_r, _s, onStage) =>
					new Promise<PrimitiveInstallOutcome>((res) => {
						stage = onStage;
						finishInstall = res;
					})
			),
		});
		const s = openAddUrl();
		fireEvent.change(sourceInput(), {
			target: { value: 'https://github.com/kolanut-labs/liner-notes' },
		});
		fireEvent.change(refInput(), { target: { value: 'main' } });
		fireEvent.click(lookUp());

		// Looking
		expect(urlState()).toBe('resolving');
		expect(panel().querySelector('[data-stage]')?.textContent).toContain('Getting a copy');
		expect(sourceInput().readOnly).toBe(true);
		expect(props.onResolveSource).toHaveBeenCalledWith(
			'https://github.com/kolanut-labs/liner-notes',
			{
				kind: null,
				name: 'liner-notes',
				gitRef: 'main',
			}
		);

		// Found
		await act(async () => finishResolve(RESOLVED));
		expect(urlState()).toBe('resolved');
		expect(within(s).getByRole('heading', { name: 'liner-notes' })).toBeDefined();
		expect(s.textContent).toContain('9c41e07');
		expect(s.textContent).toContain('4 files');
		for (const f of RESOLVED.files) expect(within(s).getByText(f)).toBeDefined();
		expect(s.querySelector('[data-dep="ikenga-artifact-builder"]')?.getAttribute('data-res')).toBe(
			'catalog'
		);
		expect(s.querySelector('[data-dep="credits-parse"]')?.getAttribute('data-res')).toBe('pinned');
		expect(s.querySelector('[data-dep="impeccable"]')?.getAttribute('data-res')).toBe('satisfied');
		const warn = s.querySelector('[data-unsigned-warning]') as HTMLElement;
		expect(warn.textContent).toContain('liner-notes is unsigned');
		expect(warn.textContent).toContain('Nobody has checked who wrote it');
		expect(warn.textContent).toContain('keeps you on this exact copy, 9c41e07, until you update it');
		const install = panel().querySelector('[data-open-install]') as HTMLButtonElement;
		expect(install.disabled).toBe(true);
		fireEvent.click(s.querySelector('[data-consent="src"]') as HTMLInputElement);
		expect(install.disabled).toBe(true);
		expect(panel().querySelector('[data-install-blocked]')?.textContent).toBe(
			'Tick all 3 boxes first.'
		);
		fireEvent.click(s.querySelector('[data-consent="dep:credits-parse"]') as HTMLInputElement);
		// ikenga-artifact-builder, which is listed, has its own non-catalog dep
		// (transitive closure), which needs its own tick too.
		expect(s.querySelector('[data-dep="frontend-design"]')?.getAttribute('data-res')).toBe(
			'pinned'
		);
		expect(install.disabled).toBe(true);
		fireEvent.click(s.querySelector('[data-consent="dep:frontend-design"]') as HTMLInputElement);
		expect(install.disabled).toBe(false);

		// Where it works, then installing
		expect(props.onInstallResolved).not.toHaveBeenCalled();
		await installFound();
		expect(urlState()).toBe('installing');
		expect(props.onInstallResolved).toHaveBeenCalledWith(RESOLVED, 'project', expect.any(Function));
		expect(panel().querySelector('[data-stage]')?.textContent).toContain('Getting liner-notes');
		await act(async () => stage('place'));
		expect(panel().querySelector('[data-stage]')?.textContent).toContain('Adding it to royalti-co');

		// done
		await act(async () =>
			finishInstall({
				scope: 'project:p1',
				placed: [
					{ kind: 'skill', name: 'liner-notes' },
					{ kind: 'skill', name: 'credits-parse' },
				],
				alsoEnabled: [],
				leftInPlace: [{ kind: 'skill', name: 'impeccable' }],
			})
		);
		expect(urlState()).toBe('done');
		expect(s.textContent).toContain('liner-notes is ready in royalti-co, with 1 more');
		expect(s.textContent).toContain('It stays on this exact copy until you update it.');
		expect(s.querySelector('[data-placed-item="liner-notes"]')?.textContent).toContain(
			'royalti-co/.claude/skills/liner-notes'
		);
		expect(s.querySelector('[data-left="impeccable"]')?.textContent).toContain('left as it is');
		fireEvent.click(within(panel()).getByRole('button', { name: 'Add another' }));
		expect(urlState()).toBe('empty');
		expect(sourceInput().value).toBe('');
	});

	it('Change the address goes back with everything kept', async () => {
		renderStore({ onResolveSource: vi.fn().mockResolvedValue(RESOLVED) });
		openAddUrl();
		fireEvent.change(sourceInput(), {
			target: { value: 'https://github.com/kolanut-labs/liner-notes' },
		});
		await act(async () => {
			fireEvent.click(lookUp());
		});
		fireEvent.click(within(panel()).getByRole('button', { name: 'Change the address' }));
		expect(sourceInput().value).toBe('https://github.com/kolanut-labs/liner-notes');
		expect(nameInput().value).toBe('liner-notes');
	});

	it('nothing found: what to try, nothing installed, the exact words, and look again', async () => {
		const msg =
			'no SKILL.md found in clone for skill "liner-notes" (looked at root, skills/liner-notes, liner-notes)';
		const resolve = vi.fn().mockRejectedValueOnce(new Error(msg)).mockResolvedValueOnce(RESOLVED);
		renderStore({ onResolveSource: resolve });
		const s = openAddUrl();
		fireEvent.change(sourceInput(), {
			target: { value: 'https://github.com/kolanut-labs/liner-notes' },
		});
		await act(async () => {
			fireEvent.click(lookUp());
		});
		expect(urlState()).toBe('error');
		expect(s.querySelector('[data-backend-error]')?.textContent).toBe(msg);
		expect(s.textContent).toContain('Nothing was installed');
		expect(s.textContent).toContain('If it holds an agent or a command, say so');
		await act(async () => {
			fireEvent.click(within(panel()).getByRole('button', { name: 'Look it up again' }));
		});
		expect(resolve).toHaveBeenCalledTimes(2);
		expect(urlState()).toBe('resolved');
	});

	it('one that changed since you looked it up isn’t installed, and says so', async () => {
		renderStore({
			onResolveSource: vi.fn().mockResolvedValue({ ...RESOLVED, requires: [] }),
			onInstallResolved: vi
				.fn()
				.mockRejectedValue(
					new Error(`pin mismatch: expected ${SHA}, the source serves ${NEW_SHA}`)
				),
		});
		const s = openAddUrl();
		fireEvent.change(sourceInput(), {
			target: { value: 'https://github.com/kolanut-labs/liner-notes' },
		});
		await act(async () => {
			fireEvent.click(lookUp());
		});
		fireEvent.click(s.querySelector('[data-consent="src"]') as HTMLInputElement);
		await installFound();
		expect(urlState()).toBe('error');
		const err = s.querySelector('[data-url-error]') as HTMLElement;
		expect(err.textContent).toContain('It changed since you looked it up');
		expect(err.textContent).toContain('isn’t what is there now');
		expect(err.textContent).toContain('Nothing was installed');
		expect(within(panel()).getByRole('button', { name: 'Look it up again' })).toBeDefined();
	});

	it('a hook from an address says it runs by itself before it is installed', async () => {
		renderStore({
			onResolveSource: vi.fn().mockResolvedValue({ ...RESOLVED, kind: 'hook', requires: [] }),
		});
		const s = openAddUrl();
		fireEvent.change(sourceInput(), { target: { value: 'https://github.com/o/hooks' } });
		await act(async () => {
			fireEvent.click(lookUp());
		});
		fireEvent.click(s.querySelector('[data-consent="src"]') as HTMLInputElement);
		const sheet = askInstall();
		expect(sheet.querySelector('[data-consent="runs"]')?.textContent).toContain(
			'Run on this computer by itself'
		);
		expect(allow(sheet).textContent).toBe('Allow and install');
	});

	it('any other failure keeps what was found and says why', async () => {
		renderStore({
			onResolveSource: vi.fn().mockResolvedValue({ ...RESOLVED, requires: [] }),
			onInstallResolved: vi.fn().mockRejectedValue(new Error('network unreachable')),
		});
		const s = openAddUrl();
		fireEvent.change(sourceInput(), {
			target: { value: 'https://github.com/kolanut-labs/liner-notes' },
		});
		await act(async () => {
			fireEvent.click(lookUp());
		});
		fireEvent.click(s.querySelector('[data-consent="src"]') as HTMLInputElement);
		await installFound();
		expect(urlState()).toBe('resolved');
		expect(panel().querySelector('[data-action-error]')?.textContent).toContain(
			'network unreachable'
		);
	});

	it('it says what it is doing while it looks', () => {
		vi.useFakeTimers();
		renderStore({ onResolveSource: vi.fn(() => new Promise<ResolvedSource>(() => {})) });
		openAddUrl();
		fireEvent.change(sourceInput(), { target: { value: 'kolanut-labs/liner-notes' } });
		fireEvent.click(lookUp());
		const stageText = () => panel().querySelector('[data-stage]')?.textContent ?? '';
		expect(stageText()).toContain('Getting it with npx');
		act(() => {
			vi.advanceTimersByTime(1300);
		});
		expect(stageText()).toContain('Looking for the skill');
		act(() => {
			vi.advanceTimersByTime(5000);
		});
		expect(stageText()).toContain('Reading what it needs');
	});
});

// ─── A browser session: packages are blocked, primitives are not ─────────────
// Registry PACKAGES need a pkg kernel the daemon does not run, so their rows
// read "Packages are installed by the server operator". Ọba primitives are
// fetched into the signed-in account's own vault, which the daemon serves, so
// their controls stay live — and a source the server would refuse (a local
// path) is stopped in the Add-from-URL sheet with its own reason.

describe('browser session · pkg vs primitive install reasons', () => {
	const PKG_REASON = 'Packages are installed by the server operator';

	it('with packages blocked, a catalog primitive stays installable', async () => {
		const props = renderStore({
			disabledReason: PKG_REASON,
			onInstall: undefined,
			onUpdate: undefined,
			onUpdateAll: undefined,
		});
		pick('cat:skill:ikenga-artifact-builder');
		// The package reason is about packages, and says nothing here.
		expect(panel().querySelector('[data-install-blocked]')).toBeNull();
		const s = askInstall();
		expect(allow(s).disabled).toBe(false);
		await act(async () => {
			fireEvent.click(allow(s));
		});
		expect(props.onInstallPrimitive).toHaveBeenCalled();
	});

	it('primitiveDisabledReason, when given, is what a primitive control reads', () => {
		renderStore({
			disabledReason: PKG_REASON,
			primitiveDisabledReason: 'Local installs are desktop-only',
			onInstallPrimitive: undefined,
		});
		pick('cat:skill:ikenga-artifact-builder');
		expect(panel().querySelector('[data-install-blocked]')?.textContent).toBe(
			'Local installs are desktop-only'
		);
	});

	it('Add from URL: a local path is stopped with the desktop-only reason, before any fetch', () => {
		const props = renderStore({
			sourceBlock: (raw) => (raw.startsWith('/') ? 'Local installs are desktop-only' : null),
		});
		const s = openAddUrl();
		const resolve = lookUp();

		fireEvent.change(sourceInput(), { target: { value: '/home/me/skills/pdf' } });
		expect(resolve.disabled).toBe(true);
		expect(resolve.title).toBe('Local installs are desktop-only');
		expect(s.querySelector('[data-source-blocked]')?.textContent).toBe(
			'Local installs are desktop-only'
		);
		// Enter in the field does not sneak a resolve through.
		fireEvent.keyDown(sourceInput(), { key: 'Enter' });
		expect(props.onResolveSource).not.toHaveBeenCalled();

		// A public URL is fine again.
		fireEvent.change(sourceInput(), { target: { value: 'https://github.com/o/pdf' } });
		expect(resolve.disabled).toBe(false);
		expect(s.querySelector('[data-source-blocked]')).toBeNull();
	});

	it('Add from URL: no sourceBlock (the desktop) never blocks a source', () => {
		renderStore();
		const s = openAddUrl();
		fireEvent.change(sourceInput(), { target: { value: '/home/me/skills/pdf' } });
		expect(lookUp().disabled).toBe(false);
		expect(s.querySelector('[data-source-blocked]')).toBeNull();
	});
});
