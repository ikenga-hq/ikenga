import type { NgwaItem } from '@ikenga/contract';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEquipment } from '@/lib/ngwa/equipment';
import type { NgwaAct, NgwaItemActionSet } from '@/lib/ngwa/use-ngwa-actions';
import { NgwaList } from './ngwa-list';

afterEach(() => {
	cleanup();
});

function makeItem(partial: Partial<NgwaItem>): NgwaItem {
	const id = partial.id ?? 'test-item';
	const name = partial.name ?? id;
	return {
		id,
		kind: 'skill',
		name,
		display_name: partial.display_name ?? name,
		description: 'A test equipment item',
		version: '1.0.0',
		latest_version: null,
		scope: { kind: 'personal' },
		origin: {
			source: 'registry',
			url: null,
			ref: null,
			resolved_version: '1.0.0',
			publisher: null,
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
			perms: null,
			last_granted_at_ms: null,
		},
		placements: [],
		usage: null,
		requires: [],
		required_by: [],
		owner_pkg_id: null,
		install_path: '/path/to/item',
		engines: ['claude'],
		...partial,
	};
}

/** The list as its page mounts it: the page keeps what is selected. */
function List({
	items,
	...rest
}: { items: NgwaItem[] } & Partial<React.ComponentProps<typeof NgwaList>>) {
	const [selected, setSelected] = useState<string | null>(null);
	return (
		<NgwaList
			rows={buildEquipment({ items, projectName: (id) => id })}
			selected={selected}
			onSelect={(r) => setSelected(r.key)}
			{...rest}
		/>
	);
}
const rows = (c: HTMLElement) =>
	[...c.querySelectorAll('[data-row]')].map((r) => r.getAttribute('data-id'));

describe('the Installed list', () => {
	it('groups by kind, with what needs attention first and nobody twice', () => {
		const { container } = render(
			<List
				items={[
					makeItem({ id: 'app-beta', kind: 'app', display_name: 'App Beta' }),
					makeItem({
						id: 'app-old',
						kind: 'app',
						display_name: 'App Old',
						state: 'update',
						latest_version: '2.0.0',
					}),
					makeItem({ id: 'skill:personal:alpha', name: 'alpha', kind: 'skill' }),
				]}
			/>
		);
		const groups = [...container.querySelectorAll('[data-group]')].map((g) => [
			g.getAttribute('data-group'),
			rows(g as HTMLElement),
		]);
		expect(groups).toEqual([
			['attention', ['app-old']],
			['apps', ['app-beta']],
			['skills', ['skill:personal:alpha']],
		]);
	});

	it('filters by kind, by place and by text', () => {
		const items = [
			makeItem({ id: 'skill:personal:groundwork', name: 'groundwork' }),
			makeItem({
				id: 'skill:project:p1:voice',
				name: 'voice',
				description: 'How the brand sounds',
				scope: { kind: 'project', project_id: 'p1' },
			}),
			makeItem({ id: 'com.x', kind: 'app' }),
		];
		const shown = (p: Partial<React.ComponentProps<typeof NgwaList>>) => {
			const { container } = render(<List items={items} {...p} />);
			const out = rows(container);
			cleanup();
			return out;
		};
		expect(shown({ group: 'apps' })).toEqual(['com.x']);
		expect(shown({ scope: 'p1' })).toEqual(['skill:project:p1:voice']);
		expect(shown({ search: 'BRAND' })).toEqual(['skill:project:p1:voice']);
		expect(shown({ view: 'attention' })).toEqual([]);
	});

	it('names the package a thing came with when it has nothing to say for itself', () => {
		render(
			<List
				items={[
					makeItem({ id: 'pkg-git', name: 'pkg-git', display_name: 'Git', kind: 'app' }),
					makeItem({
						id: 'skill:personal:git-status',
						name: 'git-status',
						description: null,
						owner_pkg_id: 'pkg-git',
					}),
				]}
			/>
		);
		expect(screen.getByRole('button', { name: /git-status/ }).textContent).toContain(
			'Came with Git'
		);
	});

	it('one row is a tab stop; arrows, Home and End move and select', () => {
		const { container } = render(
			<List items={['a', 'b', 'c'].map((id) => makeItem({ id, kind: 'app' }))} />
		);
		const all = [...container.querySelectorAll<HTMLElement>('[data-row]')];
		expect(all.map((r) => r.tabIndex)).toEqual([0, -1, -1]);
		all[0]?.focus();
		fireEvent.keyDown(all[0] as HTMLElement, { key: 'ArrowDown' });
		expect(document.activeElement).toBe(all[1]);
		expect(all[1]?.getAttribute('aria-current')).toBe('true');
		fireEvent.keyDown(all[1] as HTMLElement, { key: 'End' });
		expect(document.activeElement).toBe(all[2]);
		fireEvent.keyDown(all[2] as HTMLElement, { key: 'Home' });
		expect(document.activeElement).toBe(all[0]);
	});

	it('without actions there is no menu', () => {
		const { container } = render(<List items={[makeItem({ id: 'a', kind: 'app' })]} />);
		fireEvent.contextMenu(container.querySelector('[data-id="a"]') as HTMLElement);
		expect(screen.queryByRole('menu')).toBeNull();
	});

	it('Space turns it on or off, Enter opens the folder, double-click opens its page', () => {
		const items = [makeItem({ id: 'a', kind: 'app' })];
		const set = stubActions();
		const onOpenItem = vi.fn();
		const { container } = render(
			<List items={items} actionsFor={() => set} onOpenItem={onOpenItem} />
		);
		const row = container.querySelector('[data-id="a"]') as HTMLElement;
		fireEvent.keyDown(row, { key: ' ' });
		expect(set.toggle.run).toHaveBeenCalledTimes(1);
		fireEvent.keyDown(row, { key: 'Enter' });
		expect(set.openFolder.run).toHaveBeenCalledTimes(1);
		fireEvent.doubleClick(row);
		expect(onOpenItem).toHaveBeenCalledWith(items[0]);
	});

	it('the menu runs the picked action and closes', () => {
		const set = stubActions();
		const { container } = render(
			<List
				items={[makeItem({ id: 'a', kind: 'app', display_name: 'Alpha' })]}
				actionsFor={() => set}
			/>
		);
		fireEvent.contextMenu(container.querySelector('[data-id="a"]') as HTMLElement, {
			clientX: 40,
			clientY: 60,
		});
		const menu = screen.getByRole('menu', { name: 'Alpha' });
		expect(menu.style.left).toBe('40px');
		const remove = screen.getByRole('menuitem', { name: 'Remove…' });
		expect(remove.className).toContain('danger');
		fireEvent.click(remove);
		expect(set.remove.run).toHaveBeenCalledTimes(1);
		expect(screen.queryByRole('menu')).toBeNull();
	});
});

function act(label: string, disabledReason?: string): NgwaAct {
	return { label, disabledReason, run: vi.fn() };
}

function stubActions(): NgwaItemActionSet {
	return {
		toggle: act('Disable'),
		move: { title: 'Move to', targets: [] },
		copy: { title: 'Copy to', targets: [] },
		moveToProject: act('Move to project'),
		moveToPersonal: act('Move to personal', 'Already personal'),
		update: act('Update', '1.0.0 is the newest published version'),
		openFolder: act('Open folder'),
		remove: act('Remove…'),
		handToChi: act('Hand to Chi'),
		openView: null,
		openManifest: act('Open manifest.json'),
		revealInstallPath: act('Reveal install path'),
		resetSettings: act('Reset settings to defaults'),
		copyIyke: act('Copy as iyke'),
		iyke: 'iyke ngwa item a',
		briefChi: null,
	};
}
