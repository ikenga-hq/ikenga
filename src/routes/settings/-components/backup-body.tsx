// Settings › Storage and backup: the backups on this computer, making one, and
// restoring from one. A list that couldn't be read never looks like "none".

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import {
	type BackupSummary,
	backupDelete,
	backupExport,
	backupList,
	isRemoteWebSession,
} from '@/lib/tauri-cmd';
import { confirm as confirmDialog, save as saveDialog } from '@/lib/transport/dialog-shim';
import { NOT_AVAILABLE_ON_SERVER_YET } from '@/lib/transport/unavailable';
import { readActionsFiles } from '@/lib/actions/client';
import { RestoreWizard } from '@/shell/backup/restore-wizard';
import { backupDate, formatBytes, isSafetyCopy } from '@/shell/backup/words';
import {
	errorText,
	SettingsCard,
	SettingsEmpty,
	SettingsFailed,
	SettingsLoading,
	SettingsRow,
} from '@/shell/settings/section';

const BACKUPS_QUERY_KEY = ['settings', 'backup', 'list'] as const;

/** Newest first. One whose date can't be read goes last. */
export function byNewest(rows: readonly BackupSummary[]): BackupSummary[] {
	return [...rows].sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
}

interface ExportDraft {
	dest: string;
	includeSecrets: boolean;
	passphrase: string;
	again: string;
}

export function BackupSectionBody() {
	// The server lists and deletes its backups, but can't make or restore one.
	const remote = isRemoteWebSession();
	const qc = useQueryClient();
	const backups = useQuery({ queryKey: BACKUPS_QUERY_KEY, queryFn: () => backupList() });
	const [draft, setDraft] = useState<ExportDraft | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState<string | null>(null);
	const [restoreOpen, setRestoreOpen] = useState(false);
	// A password in a command of one's own can be read in the file, so that is said.
	const own = useQuery({
		queryKey: ['settings', 'backup', 'own-actions'],
		queryFn: async () => {
			const all = (await readActionsFiles()).personal.actions;
			// One that can't be read goes along as it is.
			return all.present && (all.document === null || (all.document.actions ?? []).length > 0);
		},
		enabled: draft !== null,
		staleTime: 0,
	});
	const rows = byNewest(backups.data ?? []);
	const refresh = () => qc.invalidateQueries({ queryKey: BACKUPS_QUERY_KEY });

	async function start() {
		setError(null);
		setDone(null);
		try {
			const stamp = new Date().toISOString().replace(/[:.]/g, '-');
			const dest = await saveDialog({
				defaultPath: `ikenga-backup-${stamp}.ikbak`,
				filters: [{ name: 'Ikenga backup', extensions: ['ikbak'] }],
			});
			if (dest) {
				setDraft({ dest, includeSecrets: true, passphrase: '', again: '' });
			}
		} catch (e) {
			setError(`Couldn’t choose where to save it: ${errorText(e)}`);
		}
	}

	const draftProblem = !draft?.includeSecrets
		? null
		: !draft.passphrase
			? 'Choose a passphrase, or leave secrets out.'
			: draft.passphrase !== draft.again
				? 'These don’t match. Type the same passphrase twice.'
				: null;

	async function backUp() {
		if (!draft || draftProblem) return;
		setBusy(true);
		setError(null);
		try {
			const res = await backupExport(draft.dest, {
				includeSecrets: draft.includeSecrets,
				passphrase: draft.includeSecrets ? draft.passphrase : undefined,
				pathMode: 'tokenized',
			});
			setDraft(null);
			const outside =
				res.path_warnings_count > 0
					? ` ${res.path_warnings_count} folder path${res.path_warnings_count === 1 ? ' is' : 's are'} outside your home folder and may not work on another computer.`
					: '';
			setDone(
				`Backed up ${formatBytes(res.size_bytes)} to ${res.path}, with ${res.pkg_count} packages and ${res.secrets_count} secrets.${outside}${(res.left_out ?? []).map((l) => ` ${l}`).join('')}`
			);
			void refresh();
		} catch (e) {
			setError(`Couldn’t back up: ${errorText(e)}`);
		} finally {
			setBusy(false);
		}
	}

	async function remove(b: BackupSummary) {
		const ok = await confirmDialog(`${b.path}\nThis can’t be undone.`, {
			title: 'Delete this backup?',
			kind: 'warning',
			okLabel: 'Delete',
		});
		if (!ok) return;
		setError(null);
		try {
			await backupDelete(b.path);
			void refresh();
		} catch (e) {
			setError(`Couldn’t delete it: ${errorText(e)}`);
		}
	}

	const newest = rows.find((b) => backupDate(b.created_at));

	return (
		<SettingsCard
			title="Backups"
			anchor="backups"
			aside={
				<>
					{backups.isSuccess && newest && (
						<span data-last-backup>Last backup {backupDate(newest.created_at)}</span>
					)}
					{!remote && (
						<>
							<Button variant="outline" size="sm" onClick={() => setRestoreOpen(true)}>
								Restore…
							</Button>
							<Button size="sm" onClick={() => void start()} disabled={busy}>
								Back up now
							</Button>
						</>
					)}
				</>
			}
		>
			{remote && (
				<div data-testid="backup-unavailable">
					<SettingsEmpty title="Backing up and restoring">
						{NOT_AVAILABLE_ON_SERVER_YET}.
					</SettingsEmpty>
				</div>
			)}
			{!draft && error && (
				<p role="alert" className="m-0 px-4 py-3 text-xs text-[var(--danger-text)]">
					{error}
				</p>
			)}
			{done && (
				<p role="status" className="m-0 px-4 py-3 text-xs text-foreground [overflow-wrap:anywhere]">
					{done}
				</p>
			)}
			{backups.isLoading && <SettingsLoading label="Reading your backups…" />}
			{backups.isError && (
				<SettingsFailed
					what="Couldn’t list your backups. They may still be there."
					why={errorText(backups.error)}
					onRetry={() => void backups.refetch()}
				/>
			)}
			{backups.isSuccess && rows.length === 0 && (
				<SettingsEmpty title="No backups yet">
					Make one before you move to another computer. Ikenga makes one by itself only before a
					restore.
				</SettingsEmpty>
			)}
			{rows.map((b) => {
				const date = backupDate(b.created_at);
				return (
					<SettingsRow
						key={b.path}
						label={
							date && isSafetyCopy(b.path) ? `${date}, made before a restore` : (date ?? b.path)
						}
						desc={
							date ? (
								<>
									{formatBytes(b.size_bytes)}, {b.has_secrets ? 'with secrets' : 'no secrets'},{' '}
									{b.pkg_count} packages
									<span className="block font-mono">{b.path}</span>
								</>
							) : (
								'Couldn’t read this file. It may be incomplete.'
							)
						}
					>
						<Button variant="ghost" size="sm" onClick={() => void remove(b)}>
							Delete…
							<span className="sr-only"> the backup {date ? `from ${date}` : b.path}</span>
						</Button>
					</SettingsRow>
				);
			})}

			<Dialog open={draft !== null} onOpenChange={(open) => !open && !busy && setDraft(null)}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Back up now</DialogTitle>
						<DialogDescription className="[overflow-wrap:anywhere]">
							Settings, shortcuts, packages, layout and lists, in one file: {draft?.dest}
						</DialogDescription>
					</DialogHeader>
					{draft && (
						<div className="space-y-4 text-[13px]">
							<div className="flex items-start justify-between gap-4">
								<span>
									Include secrets
									<span className="block text-xs text-muted-foreground">
										Encrypted with a passphrase you choose. Without it they can’t be restored.
									</span>
								</span>
								<Switch
									aria-label="Include secrets"
									checked={draft.includeSecrets}
									onCheckedChange={(on) => setDraft({ ...draft, includeSecrets: on })}
								/>
							</div>
							{draft.includeSecrets && (
								<div className="grid gap-3 sm:grid-cols-2">
									<label htmlFor="backup-pass" className="space-y-1 text-xs text-muted-foreground">
										Passphrase
										<Input
											id="backup-pass"
											type="password"
											autoComplete="new-password"
											autoFocus
											value={draft.passphrase}
											onChange={(e) => setDraft({ ...draft, passphrase: e.target.value })}
										/>
									</label>
									<label
										htmlFor="backup-pass-again"
										className="space-y-1 text-xs text-muted-foreground"
									>
										Type it again
										<Input
											id="backup-pass-again"
											type="password"
											autoComplete="new-password"
											value={draft.again}
											onChange={(e) => setDraft({ ...draft, again: e.target.value })}
										/>
									</label>
								</div>
							)}
							{/* Not known counts as yes: better said once too often. */}
							{(own.data || own.isError) && (
								<p className="m-0 text-xs text-muted-foreground" data-own-actions>
									Your own actions go along. The file isn’t locked, so a password in one of their
									commands can be read in it.
								</p>
							)}
							{(error || (draft.again && draftProblem)) && (
								<p role="alert" className="m-0 text-xs text-[var(--danger-text)]">
									{error ?? draftProblem}
								</p>
							)}
						</div>
					)}
					<DialogFooter>
						<Button variant="ghost" disabled={busy} onClick={() => setDraft(null)}>
							Cancel
						</Button>
						<Button onClick={() => void backUp()} disabled={busy || draftProblem !== null}>
							{busy ? 'Backing up…' : 'Back up'}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			{!remote && (
				<RestoreWizard
					open={restoreOpen}
					onOpenChange={setRestoreOpen}
					onStaged={(res) =>
						setDone(
							res.secrets_staged
								? 'The restore is ready, secrets included. Restart Ikenga to finish it.'
								: 'The restore is ready. Restart Ikenga to finish it.'
						)
					}
				/>
			)}
		</SettingsCard>
	);
}
