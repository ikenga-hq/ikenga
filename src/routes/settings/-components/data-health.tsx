// Settings › Storage and backup: how much Ikenga keeps here, and what was left
// behind. Broken packages are Ngwa's; only their leftovers are cleared here.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import {
	dataHealthDbSize,
	dataHealthScan,
	isRemoteWebSession,
	type PkgHealthIssue,
	pkgHealthRemove,
	pkgHealthScan,
} from '@/lib/tauri-cmd';
import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';
import { NOT_AVAILABLE_ON_SERVER_YET } from '@/lib/transport/unavailable';
import { errorText, SettingsCard, SettingsRow, State } from '@/shell/settings/section';
import { formatBytes } from '@/shell/backup/words';
import { SavedCopiesRow } from './saved-copies-row';

const KEY = ['settings', 'data-health'] as const;

/** Settings and records whose package is no longer installed. */
export function leftovers(issues: readonly PkgHealthIssue[]): PkgHealthIssue[] {
	return issues.filter((i) => i.issue.kind === 'orphan_row');
}

/** "412.0 MB, plus 3.1 MB not merged in yet". A missing file isn't zero. */
export function databaseText(s: { db_bytes: number | null; wal_bytes: number | null }): string {
	if (s.db_bytes === null) return 'There’s no database file yet.';
	const extra = s.wal_bytes ? `, plus ${formatBytes(s.wal_bytes)} of recent changes` : '';
	return `${formatBytes(s.db_bytes)}${extra}`;
}

export function DataHealthSection() {
	const qc = useQueryClient();
	const size = useQuery({ queryKey: [...KEY, 'size'], queryFn: dataHealthDbSize, retry: false });
	const scan = useQuery({ queryKey: [...KEY, 'packages'], queryFn: pkgHealthScan, retry: false });
	const links = useQuery({ queryKey: [...KEY, 'links'], queryFn: dataHealthScan, retry: false });
	const [busy, setBusy] = useState(false);
	const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
	const [details, setDetails] = useState(false);
	const checking = size.isFetching || scan.isFetching || links.isFetching;
	const left = leftovers(scan.data ?? []);
	const packages = [...new Set(left.map((i) => i.id))];
	// A server keeps no install records, and its scan says so in a first row.
	const notChecked = scan.data?.some((i) => i.issue.kind === 'records_unavailable') ?? false;
	const broken = (links.data ?? []).reduce((n, r) => n + r.orphan_count, 0);

	async function clear() {
		const ok = await confirmDialog(
			`Ikenga still keeps settings and records for ${packages.join(', ')}. ${packages.length === 1 ? 'It isn’t' : 'They aren’t'} installed any more. This can’t be undone.`,
			{ title: 'Clear what removed packages left?', kind: 'warning', okLabel: 'Clear' }
		);
		if (!ok) return;
		setBusy(true);
		setNote(null);
		const failed: string[] = [];
		for (const id of packages) {
			try {
				await pkgHealthRemove(id);
			} catch (e) {
				failed.push(`${id}: ${errorText(e)}`);
			}
		}
		setNote(
			failed.length > 0
				? { ok: false, text: `Couldn’t clear everything. ${failed.join(' ')}` }
				: { ok: true, text: 'Cleared.' }
		);
		setBusy(false);
		void qc.invalidateQueries({ queryKey: KEY });
	}

	return (
		<SettingsCard
			title="Data health"
			anchor="data-health"
			aside={
				<Button
					variant="outline"
					size="sm"
					disabled={checking}
					onClick={() => void qc.invalidateQueries({ queryKey: KEY })}
				>
					{checking ? 'Checking…' : 'Check again'}
				</Button>
			}
		>
			<SettingsRow
				label="Database"
				desc={
					size.isLoading ? (
						'Measuring…'
					) : size.isError ? (
						`Couldn’t measure it: ${errorText(size.error)}`
					) : size.data ? (
						<>
							{databaseText(size.data)}
							<span className="block font-mono">{size.data.db_path}</span>
						</>
					) : null
				}
			/>
			<SavedCopiesRow />
			<SettingsRow
				label="Left by removed packages"
				desc={
					scan.isLoading
						? 'Checking…'
						: scan.isError
							? `Couldn’t check: ${errorText(scan.error)}`
							: notChecked
								? isRemoteWebSession()
									? `${NOT_AVAILABLE_ON_SERVER_YET}.`
									: 'Not checked here.'
								: left.length === 0
									? 'Nothing left behind.'
									: `${left.length} record${left.length === 1 ? '' : 's'} from ${packages.join(', ')}`
				}
			>
				{scan.isSuccess && !notChecked && left.length > 0 && (
					<Button variant="outline" size="sm" disabled={busy} onClick={() => void clear()}>
						{busy ? 'Clearing…' : 'Clear…'}
					</Button>
				)}
				{scan.isSuccess && !notChecked && left.length === 0 && <State tone="live">Fine</State>}
			</SettingsRow>
			<SettingsRow
				label="Records that point to something deleted"
				desc={
					<>
						{links.isLoading
							? 'Checking…'
							: links.isError
								? `Couldn’t check: ${errorText(links.error)}`
								: broken === 0
									? 'None.'
									: `${broken} found. Fix them where you keep them, such as Tasks or Sales. Nothing is changed here.`}
						{details && (
							<span className="block space-y-1 pt-2">
								{links.data?.map((r) => (
									<span key={`${r.table}.${r.column}`} className="block font-mono">
										{r.table}.{r.column} → {r.parent_table}: {r.orphan_count} (
										{r.sample_ids.join(', ')}
										{r.orphan_count > r.sample_ids.length && ', …'})
									</span>
								))}
							</span>
						)}
					</>
				}
			>
				{links.isSuccess &&
					(broken === 0 ? (
						<State tone="live">Fine</State>
					) : (
						<Button
							variant="outline"
							size="sm"
							aria-expanded={details}
							onClick={() => setDetails((v) => !v)}
						>
							{details ? 'Hide them' : 'Show them'}
						</Button>
					))}
			</SettingsRow>
			<SettingsRow label="Packages" desc="Problems with a package show in Ngwa.">
				<Button asChild variant="outline" size="sm">
					<Link to="/ngwa/health">Open Ngwa’s checks</Link>
				</Button>
			</SettingsRow>
			{note && (
				<p
					role={note.ok ? 'status' : 'alert'}
					className={`m-0 px-4 py-2 text-xs ${note.ok ? 'text-foreground' : 'text-[var(--danger-text)]'}`}
				>
					{note.text}
				</p>
			)}
		</SettingsCard>
	);
}
