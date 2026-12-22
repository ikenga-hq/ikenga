// Dealing with what the install check found: the confirm before a removal, and
// a line afterwards that says exactly what was removed and what is left. Used
// on the item and in System check.

import { issueWords } from '@/lib/ngwa/equipment';
import type {
	PkgHealthIssue,
	PkgHealthRemoveAllResult,
	PkgHealthRemoveResult,
} from '@/lib/tauri-cmd';
import { pkgHealthRemove } from '@/lib/tauri-cmd';
import type { ConfirmRequest } from './ngwa-scope-model';

export type Notice = { tone: 'ok' | 'err'; text: string };

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A package folder that didn't load has no record: the package is its folder,
 *  and Remove sets that aside, as an uninstall does. Every other finding is a
 *  record in Ikenga's database. */
export function removeRequest(r: PkgHealthIssue, reinstallable: boolean): ConfirmRequest {
	const folder = r.issue.kind === 'pkgs_dir_unloadable';
	return {
		title: `Remove ${r.id}?`,
		confirmLabel: 'Remove',
		tone: 'danger',
		body: folder ? (
			<>
				<p data-remove-recoverable>
					Its folder is set aside for 7 days, then deleted. Until then it can be put back by hand.
				</p>
				<p>
					<code>{r.install_path}</code>
				</p>
				{reinstallable && (
					<p data-remove-reinstall-hint>To keep using it, cancel and choose Reinstall instead.</p>
				)}
			</>
		) : (
			<>
				<p>
					Ikenga forgets it, with its settings and what you allowed it to do. You can’t undo this.
				</p>
				{r.install_path && (
					<p>
						Any files at <code>{r.install_path}</code> are left alone.
					</p>
				)}
			</>
		),
		run: () => pkgHealthRemove(r.id),
	};
}

export function removeAllRequest(
	issues: readonly PkgHealthIssue[],
	reinstallable: readonly string[],
	run: () => Promise<unknown>
): ConfirmRequest {
	const folders = issues.filter((r) => r.issue.kind === 'pkgs_dir_unloadable');
	return {
		title: 'Remove everything that is broken?',
		confirmLabel: 'Remove all',
		tone: 'danger',
		body: (
			<>
				<p>
					The last check found {issues.length}: {issues.map((r) => r.id).join(', ')}. Their
					settings, and what you allowed them to do, are deleted. You can’t undo that.
				</p>
				<p data-removeall-rescan>
					Ikenga checks again when you confirm and removes what is broken at that moment, so the
					list can differ if something changed since.
				</p>
				{folders.length > 0 && (
					<p data-removeall-folders>
						{folders.length === 1 ? 'One folder is' : `${folders.length} folders are`} set aside for
						7 days before being deleted: {folders.map((r) => r.id).join(', ')}.
						{reinstallable.length > 0 && (
							<> To keep {reinstallable.join(', ')}, cancel and choose Reinstall.</>
						)}
					</p>
				)}
			</>
		),
		run,
	};
}

/** What one removal actually did. */
export function summarizeRemove(id: string, r: PkgHealthRemoveResult | null | undefined): Notice {
	if (!r) return { tone: 'ok', text: `Removed ${id}` };
	const parts: string[] = [];
	if (r.removed_rows > 0) parts.push(`${plural(r.removed_rows, 'record')} deleted`);
	for (const f of r.retired) {
		parts.push(
			f.backup ? `folder set aside at ${f.backup}` : 'its folder is set aside at the next start'
		);
	}
	return {
		tone: 'ok',
		text: parts.length ? `Removed ${id}: ${parts.join(', ')}` : `Nothing to remove for ${id}`,
	};
}

/** What Remove all did, and what is still there and why. "ok" only when
 *  nothing is left. */
export function summarizeRemoveAll(r: PkgHealthRemoveAllResult): Notice {
	const done: string[] = [];
	if (r.removed_records > 0) done.push(plural(r.removed_records, 'package record'));
	if (r.retired_folders.length > 0) done.push(plural(r.retired_folders.length, 'folder'));
	if (r.removed_orphans > 0) done.push(plural(r.removed_orphans, 'leftover record'));
	const head = done.length ? `Removed ${done.join(', ')}` : 'Nothing was removed';
	if (r.rescan_error) {
		return {
			tone: 'err',
			text: `${head}. Checking again failed, so we don’t know what is left: ${r.rescan_error}`,
		};
	}
	const failedById = new Map(r.failed.map((f) => [f.id, f.error]));
	const leftIds = Array.from(new Set(r.remaining.map((i) => i.id)));
	const why = leftIds.map((id) => {
		const err = failedById.get(id);
		if (err) return `${id}: ${err}`;
		const left = r.remaining.find((i) => i.id === id);
		return `${id} (${left ? issueWords(left).short.toLowerCase() : 'not known why'})`;
	});
	// A failure that is no longer listed is still named.
	for (const f of r.failed) if (!leftIds.includes(f.id)) why.push(`${f.id}: ${f.error}`);
	if (why.length === 0) return { tone: 'ok', text: head };
	return { tone: 'err', text: `${head}. Still there: ${why.join('; ')}` };
}
