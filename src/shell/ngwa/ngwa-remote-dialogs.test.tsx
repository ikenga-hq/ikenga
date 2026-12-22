// R57 · Installed Update / Remove for vault-managed git / npx items. The
// confirm dialogs drive the Ọba commands directly (mocked here): Update fetches
// exactly the SHA shown and handles a pin mismatch distinctly; Remove reads the
// links from disk, then removes one, removes all and deletes, switches them to
// another copy, or only takes it off the list, always saying what happened.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { NgwaItem } from '@ikenga/contract';
import * as cmd from '@/lib/tauri-cmd';

vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	obaUpdate: vi.fn(),
	obaSetAutoUpdate: vi.fn(),
	obaDependents: vi.fn(),
	obaUnlinkOne: vi.fn(),
	obaSafeDelete: vi.fn(),
	obaRelinkDependents: vi.fn(),
	obaForget: vi.fn(),
}));
const pick = vi.hoisted(() => vi.fn());
vi.mock('@/lib/transport/dialog-shim', () => ({ open: (...a: unknown[]) => pick(...a) }));

import { mkItem, mkPlacement } from '@/routes/ngwa/-ngwa-test-fixtures';
import {
	RemoteRemoveDialog,
	RemoteUpdateDialog,
	relinkCandidates,
	type NgwaRemoteRecord,
} from './ngwa-remote-dialogs';
import { placementTarget } from './ngwa-scope-model';

const m = vi.mocked(cmd);

const A = '3e1a9c0aaaa1111222233334444555566667777';
const B = '8b77f2d00112233445566778899aabbccddeeff0';
const MASTER = '/home/x/.local/share/ikenga/store/commands/release-status.md';
const L1 = '/home/x/.claude/commands/release-status.md';
const L2 = 'C:/Users/x/ikenga/.claude/commands/release-status.md';

const record = (over: Partial<NgwaRemoteRecord> = {}): NgwaRemoteRecord => ({
	kind: 'command',
	name: 'release-status',
	source: 'git',
	url: 'github.com/ikenga-hq/claude-commands',
	sha: A,
	ref: 'main',
	fromCatalog: false,
	pinned: true,
	hash: null,
	autoUpdate: false,
	master: MASTER,
	resolvedAtMs: Date.UTC(2026, 8, 20),
	catalogPin: null,
	catalogBehind: false,
	links: 2,
	...over,
});

const item: NgwaItem = mkItem({
	id: 'command:personal:release-status',
	kind: 'command',
	name: 'release-status',
	display_name: '/release-status',
	placements: [
		mkPlacement({
			path: L1,
			mechanism: 'file',
			in_store: true,
			link_target: MASTER,
			managed_by: 'oba',
		}),
	],
	required_by: [
		{ kind: 'workflow', name: 'release-status', item_id: null, source: null, ref: null },
	],
});
const projectCopy: NgwaItem = mkItem({
	id: 'command:project:p2:release-status',
	kind: 'command',
	name: 'release-status',
	scope: { kind: 'project', project_id: 'p2' },
	placements: [
		mkPlacement({
			path: 'C:/Users/x/other/.claude/commands/release-status.md',
			scope: { kind: 'project', project_id: 'p2' },
			mechanism: 'file',
		}),
	],
});
const scopeLabel = (k: string) => (k === 'personal' ? 'personal' : k.replace('project:', ''));
const placementPath = (p: NgwaItem['placements'][number]) => placementTarget(p, 'command');

beforeEach(() => {
	m.obaUpdate.mockResolvedValue({} as never);
	m.obaSetAutoUpdate.mockResolvedValue(true);
	m.obaDependents.mockResolvedValue([L1, L2]);
	m.obaUnlinkOne.mockResolvedValue(true);
	m.obaSafeDelete.mockResolvedValue({
		verdict: 'deleted',
		removed: true,
		dependents: [],
		message: 'ok',
	});
	m.obaRelinkDependents.mockResolvedValue([
		{ link: L1, ok: true, error: null },
		{ link: L2, ok: true, error: null },
	]);
	m.obaForget.mockResolvedValue(true);
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe('Update confirm', () => {
	function renderUpdate(rec = record(), target = { sha: B }) {
		const onClose = vi.fn();
		const onChanged = vi.fn();
		const onRecheck = vi.fn();
		render(
			<RemoteUpdateDialog
				request={{ item, record: rec, target, links: rec.links }}
				onClose={onClose}
				onChanged={onChanged}
				onRecheck={onRecheck}
			/>
		);
		return { onClose, onChanged, onRecheck, dialog: screen.getByRole('dialog') };
	}

	it('says from what to what, that nobody checked it, and updates to exactly that', async () => {
		const { dialog, onClose, onChanged } = renderUpdate();
		expect(within(dialog).getByText('Update /release-status to 8b77f2d?')).toBeDefined();
		expect(within(dialog).getAllByText('3e1a9c0').length).toBeGreaterThan(0);
		expect(within(dialog).getAllByText('8b77f2d').length).toBeGreaterThan(0);
		expect(dialog.textContent).toContain(', on main');
		expect(dialog.textContent).toContain('2 places, all updated together');
		expect(dialog.querySelector('[data-swap]')?.textContent).toBe(
			'If the new version can’t be fetched, you stay on 3e1a9c0.'
		);
		expect(dialog.querySelector('[data-trust-line]')?.textContent).toBe(
			'It isn’t in the Store’s list, so nobody but you has looked at what changed between 3e1a9c0 and 8b77f2d.'
		);
		expect(within(dialog).getByRole('button', { name: 'Stay on 3e1a9c0' })).toBeDefined();

		await act(async () => {
			fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));
		});
		expect(m.obaUpdate).toHaveBeenCalledWith('command', 'release-status', { sha: B });
		expect(onChanged).toHaveBeenCalled();
		expect(onClose).toHaveBeenCalledWith({
			ok: true,
			text: 'Updated /release-status from 3e1a9c0 to 8b77f2d, everywhere it is used',
		});
	});

	it('the auto-update box writes through obaSetAutoUpdate', async () => {
		const { dialog } = renderUpdate();
		const box = dialog.querySelector('[data-auto]') as HTMLInputElement;
		expect(box.checked).toBe(false);
		await act(async () => {
			fireEvent.click(box);
		});
		expect(m.obaSetAutoUpdate).toHaveBeenCalledWith('command', 'release-status', true);
		expect(box.checked).toBe(true);
	});

	it('one from the Store’s list has no such warning, and says where the version is from', () => {
		const { dialog } = renderUpdate(
			record({ fromCatalog: true, catalogPin: { sha: B, hash: null }, catalogBehind: true })
		);
		expect(dialog.querySelector('[data-trust-line]')).toBeNull();
		expect(within(dialog).getByText('In the Store’s list')).toBeDefined();
	});

	it('one that changed again isn’t installed, and offers another look', async () => {
		m.obaUpdate.mockRejectedValueOnce(
			new Error(`pin mismatch: the remote serves ${A.slice(0, 7)}ffff`)
		);
		const { dialog, onClose, onRecheck } = renderUpdate();
		await act(async () => {
			fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));
		});
		const err = dialog.querySelector('[data-update-error]') as HTMLElement;
		expect(err.textContent).toContain('It changed again since you looked, so nothing was installed and you are still on 3e1a9c0');
		expect(err.textContent).toContain('pin mismatch');
		expect(onClose).not.toHaveBeenCalled();
		fireEvent.click(within(dialog).getByRole('button', { name: 'Check again' }));
		expect(onRecheck).toHaveBeenCalledWith(expect.objectContaining({ name: 'release-status' }));
		expect(onClose).toHaveBeenCalledWith(null);
	});
});

describe('Remove… for one from git or npx', () => {
	function renderRemove(items: NgwaItem[] = [item, projectCopy]) {
		const onClose = vi.fn();
		const onChanged = vi.fn();
		const onForgotten = vi.fn();
		render(
			<RemoteRemoveDialog
				request={{ item, record: record() }}
				items={items}
				scopeLabel={scopeLabel}
				placementPath={placementPath}
				onClose={onClose}
				onChanged={onChanged}
				onForgotten={onForgotten}
			/>
		);
		return { onClose, onChanged, onForgotten, dialog: screen.getByRole('dialog') };
	}

	it('looks for everywhere it is used first, then lists that, what needs it and its files', async () => {
		let release: (v: string[]) => void = () => {};
		m.obaDependents.mockReturnValueOnce(new Promise((r) => (release = r)));
		const { dialog } = renderRemove();
		expect(dialog.querySelector('[data-remove-checking]')?.textContent).toContain(
			'Looking for everywhere /release-status is used'
		);
		expect(
			(within(dialog).getByRole('button', { name: 'Remove' }) as HTMLButtonElement).disabled
		).toBe(true);
		await act(async () => release([L1, L2]));
		expect(within(dialog).getByText('Used in 2')).toBeDefined();
		expect(dialog.querySelector(`[data-link="${L1}"]`)?.textContent).toContain('personal');
		expect(within(dialog).getByText('Needed by')).toBeDefined();
		expect(dialog.querySelector('[data-required-by]')?.textContent).toContain('release-status');
		expect(dialog.querySelector('[data-vault-copy]')?.textContent).toContain(MASTER);
	});

	it('can be removed from just one place', async () => {
		const { dialog, onChanged } = renderRemove();
		await waitFor(() => expect(within(dialog).getByText('Used in 2')).toBeDefined());
		await act(async () => {
			fireEvent.click(dialog.querySelector(`[data-unlink="${L2}"]`) as HTMLElement);
		});
		expect(m.obaUnlinkOne).toHaveBeenCalledWith(L2);
		expect(within(dialog).getByText('Used in 1')).toBeDefined();
		expect(onChanged).toHaveBeenCalled();
	});

	it('removing it everywhere needs a tick when something needs it, then does each and deletes', async () => {
		const { dialog, onClose } = renderRemove();
		await waitFor(() => expect(within(dialog).getByText('Used in 2')).toBeDefined());
		expect(dialog.textContent).toContain(
			'2 places use this copy. Once it’s deleted, you can’t get it back.'
		);
		expect(dialog.textContent).toContain('install it again from github.com/ikenga-hq/claude-commands');
		const confirm = dialog.querySelector('[data-remove-confirm]') as HTMLButtonElement;
		expect(confirm.textContent).toBe('Remove from 2 and delete');
		expect(confirm.disabled).toBe(true);
		expect(dialog.textContent).toContain(
			'release-status needs this and may stop working. Remove it anyway.'
		);
		fireEvent.click(dialog.querySelector('[data-ack]') as HTMLInputElement);
		expect(confirm.disabled).toBe(false);
		await act(async () => {
			fireEvent.click(confirm);
		});
		expect(m.obaUnlinkOne.mock.calls).toEqual([[L1], [L2]]);
		expect(m.obaSafeDelete).toHaveBeenCalledWith('command', 'release-status');
		expect(onClose).toHaveBeenCalledWith({
			ok: true,
			text: 'Deleted /release-status, and removed it from 2 places',
		});
	});

	it('something new using it stops the delete, lists it and keeps your choice', async () => {
		m.obaSafeDelete.mockResolvedValueOnce({
			verdict: 'refused_dependents',
			removed: false,
			dependents: ['/new/link.md'],
			message: 'has dependents',
		});
		const { dialog, onClose } = renderRemove();
		await waitFor(() => expect(within(dialog).getByText('Used in 2')).toBeDefined());
		fireEvent.click(dialog.querySelector('[data-ack]') as HTMLInputElement);
		await act(async () => {
			fireEvent.click(dialog.querySelector('[data-remove-confirm]') as HTMLElement);
		});
		expect(onClose).not.toHaveBeenCalled();
		expect(within(dialog).getByText('Used in 1')).toBeDefined();
		expect(dialog.querySelector('[data-remove-note]')?.textContent).toContain(
			'your choice is kept'
		);
		expect((dialog.querySelector('[data-choice="unlink"] input') as HTMLInputElement).checked).toBe(
			true
		);
	});

	it('files outside Ikenga’s own folder are never deleted', async () => {
		m.obaDependents.mockResolvedValueOnce([]);
		m.obaSafeDelete.mockResolvedValueOnce({
			verdict: 'refused_external',
			removed: false,
			dependents: [],
			message: 'external',
		});
		const { dialog, onClose } = renderRemove([item]);
		await waitFor(() => expect(dialog.textContent).toContain('Nothing uses it.'));
		fireEvent.click(dialog.querySelector('[data-ack]') as HTMLInputElement);
		await act(async () => {
			fireEvent.click(dialog.querySelector('[data-remove-confirm]') as HTMLElement);
		});
		expect(onClose).not.toHaveBeenCalled();
		expect(dialog.querySelector('[data-remove-note]')?.textContent).toContain(
			'Its files are outside the folder Ikenga looks after'
		);
	});

	it('switching points everything at the other copy, then deletes this one', async () => {
		const { dialog, onClose } = renderRemove();
		await waitFor(() => expect(within(dialog).getByText('Used in 2')).toBeDefined());
		fireEvent.click(dialog.querySelector('[data-choice="relink"] input') as HTMLInputElement);
		expect(dialog.querySelector('[data-relink-target]')?.textContent).toContain(
			'C:/Users/x/other/.claude/commands/release-status.md'
		);
		// What needs it still has it, so there is nothing to tick.
		expect(dialog.querySelector('[data-ack]')).toBeNull();
		const confirm = dialog.querySelector('[data-remove-confirm]') as HTMLButtonElement;
		expect(confirm.textContent).toBe('Switch and delete');
		await act(async () => {
			fireEvent.click(confirm);
		});
		expect(m.obaRelinkDependents).toHaveBeenCalledWith(
			[L1, L2],
			'C:/Users/x/other/.claude/commands/release-status.md'
		);
		expect(m.obaSafeDelete).toHaveBeenCalled();
		expect(onClose).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
	});

	it('another folder can be chosen; if switching fails, this copy is kept', async () => {
		pick.mockResolvedValueOnce('/picked/release-status.md');
		m.obaRelinkDependents.mockResolvedValueOnce([
			{ link: L1, ok: true, error: null },
			{ link: L2, ok: false, error: 'permission denied' },
		]);
		const { dialog, onClose } = renderRemove([item]);
		await waitFor(() => expect(within(dialog).getByText('Used in 2')).toBeDefined());
		fireEvent.click(dialog.querySelector('[data-choice="relink"] input') as HTMLInputElement);
		expect((dialog.querySelector('[data-remove-confirm]') as HTMLButtonElement).disabled).toBe(
			true
		);
		await act(async () => {
			fireEvent.click(dialog.querySelector('[data-pickcopy]') as HTMLElement);
		});
		expect(pick).toHaveBeenCalledWith(
			expect.objectContaining({ directory: false, multiple: false })
		);
		expect(dialog.querySelector('[data-relink-target]')?.textContent).toContain(
			'/picked/release-status.md'
		);
		await act(async () => {
			fireEvent.click(dialog.querySelector('[data-remove-confirm]') as HTMLElement);
		});
		expect(m.obaSafeDelete).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
		expect(dialog.querySelector('[data-relink-failures]')?.textContent).toContain(
			'permission denied'
		);
	});

	it('taking it off the list touches no files', async () => {
		const { dialog, onClose, onForgotten } = renderRemove();
		await waitFor(() => expect(within(dialog).getByText('Used in 2')).toBeDefined());
		fireEvent.click(dialog.querySelector('[data-choice="forget"] input') as HTMLInputElement);
		const confirm = dialog.querySelector('[data-remove-confirm]') as HTMLButtonElement;
		expect(confirm.textContent).toBe('Take it off the list');
		expect(confirm.disabled).toBe(false);
		await act(async () => {
			fireEvent.click(confirm);
		});
		expect(m.obaForget).toHaveBeenCalledWith('command', 'release-status');
		expect(m.obaUnlinkOne).not.toHaveBeenCalled();
		expect(m.obaSafeDelete).not.toHaveBeenCalled();
		expect(onForgotten).toHaveBeenCalledWith(expect.objectContaining({ name: 'release-status' }));
		expect(onClose).toHaveBeenCalledWith({
			ok: true,
			text: 'Took /release-status off the list. Its files are as they were.',
		});
	});
});

describe('relinkCandidates', () => {
	it('lists same-named real copies in other scopes, never store links or the master', () => {
		const out = relinkCandidates([item, projectCopy], record(), scopeLabel, placementPath);
		expect(out).toEqual([
			{ path: 'C:/Users/x/other/.claude/commands/release-status.md', label: 'p2' },
		]);
	});
});
