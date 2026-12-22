import { describe, expect, it } from 'vitest';
import { issueWords } from '@/lib/ngwa/equipment';
import type * as cmd from '@/lib/tauri-cmd';
import { summarizeRemove, summarizeRemoveAll } from './install-checks';

describe('what the install check found, in words', () => {
	const short = (issue: cmd.PkgHealthIssue['issue']) =>
		issueWords({ id: 'x', install_path: '', enabled: true, detail: '', issue }).short;
	it('a leftover record is not a broken package; each other kind has its own word', () => {
		expect(short({ kind: 'orphan_row', table: 'pkg_settings' })).toBe('Left over');
		expect(short({ kind: 'manifest_missing' })).toBe('Files missing');
		expect(short({ kind: 'pkgs_dir_unloadable' })).toBe('Didn’t load');
		expect(short({ kind: 'register_failed' })).toBe('Didn’t load');
		expect(short({ kind: 'pkgs_dir_duplicate', served_path: '/p/a' })).toBe('Duplicate');
	});
});

describe('the line after a removal', () => {
	const base = {
		removed_records: 0,
		removed_orphans: 0,
		retired_folders: [] as cmd.PkgHealthRetiredFolder[],
		failed: [] as Array<{ id: string; error: string }>,
		remaining: [] as cmd.PkgHealthIssue[],
		rescan_error: null as string | null,
	};
	const folder = { id: 'com.ikenga.meetings', path: '/p/m', backup: '/p/.uninstalled-m-1' };

	it('names every kind removed and is ok only when nothing is left', () => {
		expect(summarizeRemoveAll({ ...base, removed_records: 1, retired_folders: [folder] })).toEqual({
			tone: 'ok',
			text: 'Removed 1 package record, 1 folder',
		});
		expect(
			summarizeRemoveAll({
				...base,
				removed_records: 2,
				removed_orphans: 3,
				retired_folders: [folder, folder],
			}).text
		).toBe('Removed 2 package records, 2 folders, 3 leftover records');
	});

	it('says what was left and why', () => {
		const left: cmd.PkgHealthIssue = {
			id: 'com.ikenga.meetings',
			install_path: '/p/m',
			enabled: false,
			issue: { kind: 'pkgs_dir_unloadable' },
			detail: 'x',
		};
		expect(summarizeRemoveAll({ ...base, remaining: [left] })).toEqual({
			tone: 'err',
			text: 'Nothing was removed. Still there: com.ikenga.meetings (didn’t load)',
		});
		expect(summarizeRemoveAll({ ...base, removed_records: 1, rescan_error: 'db locked' })).toEqual({
			tone: 'err',
			text: 'Removed 1 package record. Checking again failed, so we don’t know what is left: db locked',
		});
		expect(summarizeRemoveAll({ ...base, failed: [{ id: 'orphan rows', error: 'busy' }] })).toEqual(
			{ tone: 'err', text: 'Nothing was removed. Still there: orphan rows: busy' }
		);
	});

	it('one removal names the records deleted or where the folder went', () => {
		expect(summarizeRemove('a', { removed_rows: 3, retired: [] }).text).toBe(
			'Removed a: 3 records deleted'
		);
		expect(summarizeRemove('m', { removed_rows: 0, retired: [folder] }).text).toBe(
			'Removed m: folder set aside at /p/.uninstalled-m-1'
		);
	});
});
