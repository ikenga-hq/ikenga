// The picked package, beside the Store's list: what it does, what it would be
// able to do, what comes with it and how we know it is the real one. Install
// opens the install sheet; the foot then shows how it is going.

import type { NgwaItem } from '@ikenga/contract';
import { useMemo, useState } from 'react';
import { type NgwaStoreEntry, storeName } from '@/lib/ngwa/enrichment';
import { useInstallRun } from '@/lib/ngwa/install-progress';
import { kindWord } from '@/lib/ngwa/location';
import { canListAll, manifestLines } from '@/lib/ngwa/permission-words';
import { formatBytes, type StoreManifest } from '@/lib/ngwa/store-detail';
import { type StoreRouteCaps, storeInstallRoute } from '@/lib/ngwa/store-install-route';
import { cancelStoreInstall, type StoreInstallScope } from '@/lib/ngwa/use-store-install';
import { type PrimitiveCatalogEntry, resolveCatalogClosure } from '@/lib/registry/primitives';
import type { ClaudeStoreEntry } from '@/lib/tauri-cmd';
import { NOT_AVAILABLE_ON_SERVER_YET } from '@/lib/transport/unavailable';
import { handToChi } from '@/shell/companion/companion-store';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { InstallProgressRow } from './install-progress-row';
import {
	type InstallConsent,
	InstallSheet,
	manifestConsents,
	manifestNotAsked,
	manifestWebNote,
} from './install-sheet';
import { Fact, Note, SideHeading } from './ngwa-page';
import { BringsAlong, extraConsents, ObaTrust, PanelHead } from './ngwa-store-primitives';
import { PermissionList } from './permission-list';
import {
	footRun,
	type PendingAction,
	type StoreDetailLoader,
	useStoreDetail,
} from './store-detail-query';

const REQUIRE_WORD: Record<string, string> = {
	mcp: 'tool',
	bundle: 'skill set',
};

/** "2 skills, 1 command and a background service", or null when it is alone. */
export function comesWith(m: StoreManifest): string | null {
	const counts = new Map<string, number>();
	const add = (word: string, n: number) => {
		if (n > 0) counts.set(word, (counts.get(word) ?? 0) + n);
	};
	for (const r of m.requires ?? []) add(REQUIRE_WORD[r.kind] ?? r.kind, 1);
	add('tool', m.mcp?.length ?? 0);
	add('background service', m.sidecars?.length ?? 0);
	const parts = [...counts].map(([w, n]) => `${n} ${n === 1 ? w : `${w}s`}`);
	const last = parts.pop();
	return last ? (parts.length ? `${parts.join(', ')} and ${last}` : last) : null;
}

export function StorePanel({
	entry,
	loadDetail,
	projectLabel,
	onClose,
	onInstall,
	onUpdate,
	pendingAction,
	actionError,
	onRetry,
	onReviewApproval,
	onReviewTrust,
	disabledReason,
	routeCaps,
	vault,
	catalogEntries,
	installedKeys,
}: {
	entry: NgwaStoreEntry;
	loadDetail: StoreDetailLoader | undefined;
	/** The project install target, or null when there is none (DEC-71). */
	projectLabel: string | null;
	onClose: () => void;
	onInstall?: (entry: NgwaStoreEntry, scope: StoreInstallScope) => void;
	onUpdate?: (entry: NgwaStoreEntry) => void;
	/** The install/update in flight for this entry (the real promise). */
	pendingAction: PendingAction | null;
	/** The last install/update failure for this entry. */
	actionError: string | null;
	/** Repeat the last failed install / update. */
	onRetry?: () => void;
	/** Set while this entry's update is held for approval: opens the review. */
	onReviewApproval?: () => void;
	onReviewTrust: (item: NgwaItem) => void;
	disabledReason?: string;
	/** What this host can install (pkg kernel / Ọba path). */
	routeCaps: StoreRouteCaps;
	/** The vault as listed now (an Ọba install shows as installed from it). */
	vault: readonly ClaudeStoreEntry[];
	/** The whole signed catalog, for the Ọba route's closure. */
	catalogEntries: readonly PrimitiveCatalogEntry[];
	installedKeys: ReadonlySet<string>;
}) {
	const [asking, setAsking] = useState(false);
	const detail = useStoreDetail(entry, loadDetail, true);
	const version = detail.data ?? null;
	const manifest = version?.manifest ?? null;
	// Re-asked once the manifest is in: a "skill" pkg that ships a sidecar, MCP
	// server or UI is a real package and is blocked before any consent.
	const route = storeInstallRoute(entry, routeCaps, manifest, vault);
	const oba = route.via === 'oba' ? route : null;
	const altClosure = useMemo(
		() => (oba ? resolveCatalogClosure(oba.row.entry, catalogEntries, installedKeys) : []),
		[oba, catalogEntries, installedKeys]
	);
	// The Ọba route installs the catalog twin, so what it asks consent for is
	// the twin's: each dep from outside the catalog, and an unpinned source.
	const consents = useMemo<InstallConsent[]>(() => {
		if (!oba) return manifest ? manifestConsents(manifest) : [];
		const out = extraConsents(altClosure, oba.row.name);
		if (!oba.pinned) {
			out.unshift({
				id: 'unpinned',
				says: 'Come from a source nobody has checked',
				detail: `The Store’s list doesn’t say which version of ${oba.row.name} was looked at. You get whatever ${oba.row.source} serves today.`,
			});
		}
		return out;
	}, [oba, manifest, altClosure]);
	const busy = pendingAction !== null;
	const name = manifest?.name ?? storeName(entry);
	const run = footRun(useInstallRun(entry.id), pendingAction, actionError, name);
	const installed = Boolean(entry.installedItem) || (oba !== null && oba.row.installed !== null);

	let blocked: string | null = null;
	if (!onInstall) blocked = disabledReason ?? NOT_AVAILABLE_ON_SERVER_YET;
	else if (route.via === 'blocked') blocked = route.reason;
	else if (!loadDetail)
		blocked = 'The Store’s list hasn’t loaded, so what it asks for isn’t known.';
	else if (detail.isLoading) blocked = 'Reading what it asks for…';
	else if (!manifest) blocked = 'What it asks for couldn’t be read.';
	else if (!oba && !canListAll(manifest.permissions))
		blocked = 'Part of what it asks for couldn’t be read, so it can’t be installed.';

	const lines = manifest && !oba ? manifestLines(manifest.permissions) : [];
	const notAsked = manifest && !oba ? manifestNotAsked(manifest) : null;
	const webNote = manifest && !oba ? manifestWebNote(manifest) : null;
	const with_ = manifest && !oba ? comesWith(manifest) : null;
	const settings = manifest?.settings?.schema?.length ?? 0;
	const about = [
		`${kindWord(entry.kind)}${manifest?.author?.name ? ` by ${manifest.author.name}` : ''}`,
		`version ${entry.latestVersion}`,
		formatBytes(version?.size),
	]
		.filter(Boolean)
		.join(', ');
	const verb = entry.broken ? 'Reinstall' : 'Install';

	return (
		<>
			<div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
				<PanelHead title={name} about={about} onClose={onClose} />
				<p className="pt-3 text-[13px] text-foreground">
					{entry.description ?? 'It doesn’t say what it does.'}
				</p>
				{oba && (
					<p className="pt-2 text-[13px] text-muted-foreground" data-oba-note>
						From a browser this installs the copy on {oba.row.source}, not the package.
					</p>
				)}

				{detail.isLoading && (
					<p role="status" className="pt-4 text-[13px] text-muted-foreground">
						Reading what it asks for…
					</p>
				)}
				{!detail.isLoading && !loadDetail && (
					<p data-detail-missing className="pt-4 text-[13px] text-muted-foreground">
						The Store’s list hasn’t loaded, so what it asks for isn’t known.
					</p>
				)}
				{!detail.isLoading && detail.error && (
					<div className="pt-4">
						<Note
							tone="danger"
							data-detail-error=""
							title="Couldn’t read what it asks for"
							actions={
								<PanelButton kind="outline" onClick={() => void detail.refetch()}>
									Try again
								</PanelButton>
							}
						>
							{typeof navigator !== 'undefined' && navigator.onLine === false
								? 'That needs a connection.'
								: (detail.error as Error).message}
						</Note>
					</div>
				)}

				{manifest && (
					<div className="pt-5">
						<SideHeading>It will be able to</SideHeading>
						{oba ? (
							<p className="text-[13px] text-muted-foreground">
								Nothing of its own. It can only ask an agent, and the agent’s own limits apply.
							</p>
						) : (
							<>
								{lines.length > 0 && <PermissionList lines={lines} stacked />}
								{notAsked && (
									<p className="pt-1.5 text-xs text-muted-foreground" data-not-asked>
										{notAsked}
									</p>
								)}
							</>
						)}
						{oba ? (
							<BringsAlong deps={altClosure} name={oba.row.name} />
						) : (
							with_ && (
								<div data-requires className="pt-5">
									<SideHeading>It brings along</SideHeading>
									{(manifest.mcp?.length ?? 0) > 0 && (
										<Fact name="Tools">{manifest.mcp?.length}</Fact>
									)}
									{(manifest.sidecars?.length ?? 0) > 0 && (
										<Fact name="Background services">{manifest.sidecars?.length}</Fact>
									)}
									{(manifest.requires ?? []).map((r) => (
										<Fact key={`${r.kind}:${r.name}`} name={kindWord(r.kind)}>
											{r.name}
										</Fact>
									))}
								</div>
							)
						)}
						<SideHeading>How we know it is {name}</SideHeading>
						{oba ? (
							<ObaTrust entry={oba.row.entry} />
						) : (
							<p className="text-[13px] text-muted-foreground" data-trust-how>
								Ikenga signed the list this came from. The download must match the list, or nothing
								is installed.
								{!manifest.signature && ' Whoever made it hasn’t signed it themselves.'}
							</p>
						)}
						{settings > 0 && (
							<>
								<SideHeading>Settings</SideHeading>
								<p className="text-[13px] text-muted-foreground">
									{settings === 1 ? 'One setting' : `${settings} settings`}, on its page once it is
									installed.
								</p>
							</>
						)}
					</div>
				)}
			</div>

			<div
				data-sheetfoot
				className="flex flex-none flex-wrap items-center gap-2 border-t border-border-soft px-5 py-3"
			>
				{run && (
					<InstallProgressRow
						run={run}
						onCancel={() => void cancelStoreInstall(entry.id)}
						onRetry={onRetry}
					/>
				)}
				{onReviewApproval && !busy && (
					<>
						<p
							role="status"
							data-needs-approval
							className="w-full text-[13px] text-[var(--achievement-text)]"
						>
							{entry.latestVersion} asks for something new
						</p>
						<PanelButton kind="outline" onClick={onReviewApproval}>
							Review
						</PanelButton>
					</>
				)}
				{run && (run.status === 'running' || onRetry) ? null : entry.isUpdate ? (
					<PanelButton
						kind="primary"
						data-panel-update=""
						disabled={!onUpdate || busy}
						aria-busy={busy || undefined}
						title={onUpdate ? undefined : (disabledReason ?? NOT_AVAILABLE_ON_SERVER_YET)}
						onClick={() => onUpdate?.(entry)}
					>
						Update to {entry.latestVersion}
					</PanelButton>
				) : installed && !entry.broken ? (
					<p className="text-[13px] text-muted-foreground">Installed</p>
				) : (
					<>
						{entry.broken && (
							<p
								className="w-full text-[13px] text-[var(--danger-text)]"
								data-broken-note
								title={entry.broken}
							>
								It is on this computer but didn’t load.
							</p>
						)}
						{blocked ? (
							<p className="w-full text-xs text-muted-foreground" data-install-blocked>
								{blocked}
							</p>
						) : (
							<p className="w-full text-xs text-muted-foreground">
								You choose which projects can use it in the next step.
							</p>
						)}
						<PanelButton
							kind="primary"
							data-open-install=""
							disabled={blocked !== null || busy}
							title={blocked ?? undefined}
							onClick={() => setAsking(true)}
						>
							{verb} {name}
						</PanelButton>
						<PanelButton
							kind="quiet"
							onClick={() =>
								handToChi(`Tell me about ${entry.name} ${entry.latestVersion} before I install it`)
							}
						>
							Hand to Chi
						</PanelButton>
					</>
				)}
				{entry.installedItem && (
					<PanelButton
						kind="quiet"
						onClick={() => entry.installedItem && onReviewTrust(entry.installedItem)}
					>
						See what it can do
					</PanelButton>
				)}
			</div>

			{asking && manifest && onInstall && (
				<InstallSheet
					name={name}
					verb={verb}
					subtitle={entry.description}
					about={[
						manifest.author?.name && `By ${manifest.author.name}`,
						oba ? 'unsigned' : manifest.signature ? 'signed' : 'from Ikenga’s signed list',
						`version ${entry.latestVersion}`,
					]
						.filter(Boolean)
						.join(' · ')}
					consents={consents}
					notAsked={notAsked}
					webNote={webNote}
					brings={with_ && `It brings along ${with_}.`}
					projectLabel={projectLabel}
					blocked={blocked}
					onInstall={(scope) => onInstall(entry, scope)}
					onClose={() => setAsking(false)}
				/>
			)}
		</>
	);
}
