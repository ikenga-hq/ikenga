import { describe, expect, it } from 'vitest';
import { mkItem, mkPlacement, scopesItems } from '@/routes/ngwa/-ngwa-test-fixtures';
import type { PkgHealthIssue, PkgPermissionViolation } from '@/lib/tauri-cmd';
import { attentionSummary, buildEquipment, filterEquipment, needsAttention } from './equipment';
import { copiesKey } from './kept-copies';

const projectName = (id: string) => ({ p1: 'royalti-co', p2: 'ikenga' })[id] ?? id;
const build = (over: Partial<Parameters<typeof buildEquipment>[0]> = {}) =>
	buildEquipment({ items: scopesItems(), activeProjectId: 'p1', projectName, ...over });
const issue = (id: string, kind = 'manifest_missing'): PkgHealthIssue =>
	({ id, install_path: `/pkgs/${id}`, enabled: true, issue: { kind }, detail: 'why' }) as never;
const stopped = (pkg_id: string, attempted: string, at = 1): PkgPermissionViolation => ({
	id: at,
	pkg_id,
	scope_kind: 'http',
	attempted,
	declared: '',
	occurred_at: at,
});

describe('the Installed rows', () => {
	it('two copies are one row, the open project’s copy first, and it says which is hidden', () => {
		const gw = build().filter((r) => r.label === 'groundwork' && r.kind === 'skill');
		expect(gw).toHaveLength(1);
		expect(gw[0]?.item?.scope).toEqual({ kind: 'project', project_id: 'p1' });
		expect(gw[0]?.problems.map((p) => p.short)).toEqual(['Two copies']);
		expect(gw[0]?.detail).toBe('Your personal copy is hidden by royalti-co’s copy');
	});

	it('an item with several problems is one row, worst first', () => {
		const items = scopesItems().map((i) =>
			i.id === 'com.ikenga.tasks'
				? { ...i, state: 'update' as const, version: '0.8.2', latest_version: '0.9.0' }
				: i
		);
		const rows = build({
			items,
			issues: [issue('com.ikenga.tasks')],
			violations: [
				stopped('com.ikenga.tasks', 'https://a.com/', 1),
				stopped('com.ikenga.tasks', 'https://a.com/', 2),
			],
		});
		const tasks = rows.filter((r) => r.item?.id === 'com.ikenga.tasks');
		expect(tasks).toHaveLength(1);
		expect(tasks[0]?.problems.map((p) => p.kind)).toEqual(['broken', 'blocked', 'update']);
		expect(tasks[0]?.problems[1]?.text).toBe(
			'It tried to reach a website it may not: a.com, twice'
		);
		expect(filterEquipment(rows, { view: 'attention' }).filter((r) => r === tasks[0])).toHaveLength(
			1
		);
		expect(attentionSummary(rows).find((a) => a.id === 'com.ikenga.tasks')?.problems).toHaveLength(
			3
		);
	});

	it('a package that never loaded has a row; leftovers and unchecked installs have none', () => {
		const rows = build({
			issues: [
				issue('com.x.gone', 'pkgs_dir_unloadable'),
				issue('old', 'orphan_row'),
				issue('*', 'records_unavailable'),
			],
		});
		const made = rows.filter((r) => r.item === null);
		expect(made.map((r) => r.issue?.id)).toEqual(['com.x.gone']);
		expect(made[0]?.worksIn).toBe('—');
	});

	it('keeping both copies takes the problem away until one of them changes', () => {
		const first = build().find((r) => r.conflict);
		if (!first?.conflict) throw new Error('no conflict in the fixture');
		const kept = [copiesKey(first.conflict)];
		expect(build({ kept }).some((r) => r.conflict)).toBe(false);
		// Still two copies, for the page that compares them.
		expect(build({ kept }).some((r) => r.pair)).toBe(true);
		const items = scopesItems().map((i) =>
			i.id === 'skill:project:p1:groundwork' ? { ...i, version: '9.9.9' } : i
		);
		expect(build({ items, kept }).some((r) => r.conflict)).toBe(true);
	});

	it('a stopped service and a waiting approval are problems; a turned-off one is not', () => {
		const rt = {
			state: 'crashed' as const,
			pid: null,
			uptime_s: null,
			restarts: 3,
			last_err: 'exit 1',
			last_crash_ms: 1,
		};
		const pkg = (id: string, over: object) => mkItem({ id, kind: 'app', name: id, ...over });
		const rows = build({
			items: [
				pkg('com.a', { runtime: rt }),
				pkg('com.b', { runtime: rt, state: 'disabled' }),
				pkg('com.c', {
					trust: {
						state: 'needs_approval',
						signed: true,
						auto_trusted: false,
						review_pending: false,
						perms: null,
						last_granted_at_ms: null,
					},
				}),
			],
		});
		const kinds = Object.fromEntries(rows.map((r) => [r.item?.id, r.problems.map((p) => p.kind)]));
		expect(kinds).toEqual({ 'com.a': ['stopped'], 'com.b': [], 'com.c': ['approval'] });
		expect(rows.find((r) => r.item?.id === 'com.b')?.off).toBe(true);
	});

	it('a newer git copy counts as an update even though the registry doesn’t list it', () => {
		const items = [
			mkItem({
				id: 'skill:personal:x',
				kind: 'skill',
				name: 'x',
				placements: [mkPlacement({ path: '/h/.claude/skills/x' })],
			}),
		];
		expect(build({ items }).some(needsAttention)).toBe(false);
		const rows = build({ items, updates: new Map([['skill:personal:x', '2.0.0']]) });
		expect(filterEquipment(rows, { view: 'updates' })).toHaveLength(1);
	});
});
